import {
  createAlgaPayExternalReferenceResolver, deriveAlgaPayCustomerRef, deriveAlgaPayInvoiceExternalRef,
} from '@alga-psa/billing/services/algapay/publishPolicy';
import { resolveInvoiceCollectionOwner } from '@alga-psa/billing/services/invoiceCollectionOwner';
import '../../../test-utils/nextApiMock';
import { isDeepStrictEqual } from 'node:util';
import { runWithApiKeyUser } from '@alga-psa/auth';
import { runWithTenant } from '@alga-psa/db';
import { AccountingAdapterRegistry } from '@alga-psa/billing/adapters/accounting/registry';
import { applyCreditToInvoiceInternal } from '@alga-psa/billing/actions/creditActions';
import type {
  AdjustmentAccountingEconomics, AdjustmentAccountingProvider, AdjustmentAccountingRemoteRecord, AdjustmentAccountingStepRequest,
} from '@alga-psa/types';
import type { AccountingSyncOperation } from '@alga-psa/billing/services/accountingSync/accountingSync.types';
import { readAdjustmentAccountingConnections } from '../../../../ee/server/src/lib/billing/accountingSync/algapayAccounting';
import { closeAdjustmentReconciliation, readAdjustmentReconciliation, reconcileAdjustmentOperations } from '../../../../ee/server/src/lib/billing/accountingSync/adjustmentReconciliation';
import { manuallyReconcileAlgaPayAccountingAction } from '../../../../ee/server/src/lib/billing/accountingSync/adjustmentReconciliationAction';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { AutopayService } from '../../../../ee/server/src/lib/payments/AutopayService';
import { StripePaymentProvider } from '../../../../ee/server/src/lib/payments/StripePaymentProvider';
import { startInvoiceAutopay as kickoffTemporalAutopay } from '../../../../ee/server/src/lib/temporal/invoiceAutopay';
import { chargeInvoiceWithAutopayNow, startInvoiceAutopay } from '@alga-psa/billing/services/autopayBridge';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import knex, { type Knex } from 'knex';
import { EmulatorHost } from '@alga-psa/emulator-host';
import algapay from '@alga-psa/emulator-algapay';
import xeroEmulator from '@alga-psa/emulator-xero';
import { XeroAdapter } from '@alga-psa/billing/adapters/accounting/xeroAdapter';
import { XeroClientService } from '../../../../packages/integrations/src/lib/xero/xeroClientService';
import { createTestService } from '../../../test-utils/billingTestHelpers';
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
  registerAlgaPayDelegationMutationHandlers,
  getAlgaPayInvoiceTimeline,
  getAlgaPayInvoiceEmailCollection,
  getAlgaPayPortalInvoiceContexts,
  evaluateAlgaPayConfirmationPreconditions,
  verifyDirectDelegatedCollection,
  type AlgaPaySecretStore,
  type AlgaPayServerConfig,
} from '@alga-psa/billing/services/algapay';
import { algapayAdjustmentTables } from '@alga-psa/db';
import type { IUserWithRoles } from '@alga-psa/types';
import { releaseAlgaPayRepayment } from '@alga-psa/billing/services/algapay/repaymentCollection';
import { hasAlgaPayExternalRefundHold } from '@alga-psa/billing/services/algapay/externalRefundHold';
import { registerAlgaPayDeliveryHandlers } from '@alga-psa/billing/services/algapay/deliveryHandlers';
import { registerAlgaPayConfirmationHandlers } from '@alga-psa/billing/services/algapay/confirmationHandlers';
import { reconcileMoneyFromSnapshot, resolveReconciliationDiscrepancyByDedupeKeyInTx } from '@alga-psa/billing/services/algapay/moneyPostingHandlers';
import { refundScopeDedupeKey } from '@alga-psa/billing/services/algapay/adjustmentRefundConflict';
import { readAlgaPayLegacyRefundCapacity } from '@alga-psa/billing/services/algapay/adjustmentQuote';
import { resolveAlgaPayReviewDiscrepancyAction } from '@alga-psa/billing/actions/algapayOperationsActions';
import { acknowledgeAlgaPayDelegationReconciliationAction } from '@alga-psa/billing/actions/algapayDelegationActions';
import { computeBalanceDue } from '@alga-psa/billing/lib/balanceDue';
import { getInvoiceAdjustmentLineLimits } from '@alga-psa/billing/lib/invoiceAdjustmentAllocation';
import { issueRefundCredit, prepareRefundCreditAccounting } from '@alga-psa/billing/services/algapay/issueRefundCredit';
import { lockTenantBilling } from '@alga-psa/billing/lib/billing/billingMutationLock';
import {
  claimAdjustmentCreditWork, fulfillAdjustmentCreditWork, runAdjustmentCreditWorker,
} from '@alga-psa/billing/services/algapay/adjustmentCreditWorker';
import { convertAlgaPayAdjustmentLeg, deriveAdjustmentOutcome, readAlgaPayAdjustment, releaseAlgaPayAdjustmentLeg, retryAlgaPayAdjustmentLeg } from '@alga-psa/billing/services/algapay/adjustmentRecovery';
import { inspectAlgaPayAdjustmentSettlements } from '@alga-psa/billing/services/algapay/adjustmentQuote';
import { calculateSettlementCapacity } from '@alga-psa/billing/services/algapay/adjustmentQuoteCalculation';
import { cashEligibilityError, quoteAlgaPayAdjustmentForInput } from '@alga-psa/billing/services/algapay/adjustmentQuoteForInput';
import { readRepaymentWaits } from '@alga-psa/billing/services/algapay/repaymentWait';
import { submitAlgaPayAdjustment } from '@alga-psa/billing/services/algapay/adjustmentSubmission';

import { describeInvoicePaymentSources } from '@alga-psa/billing/lib/payments/paymentSources';
import { findLocalVoidBlocker } from '@alga-psa/billing/lib/invoiceVoidCore';
import { AccountingExportService } from '@alga-psa/billing/services/accountingExportService';
import { reverseCreditApplicationsForInvoice } from '@alga-psa/billing/lib/creditReversal';
import { voidInvoiceLocally } from '@alga-psa/billing/lib/invoiceVoidCore';
import { planAdjustmentDelivery } from '../../../../ee/server/src/lib/billing/accountingSync/algapayAccounting';
import type { AccountingExternalChange } from '@alga-psa/types';
import { SyncMappingLedger } from '@alga-psa/billing/services/accountingSync/syncMappingLedger';
import { filterAdjustmentEchoes, planAdjustmentSync, prepareAdjustmentAccounting, queueAdjustmentAccounting } from '@alga-psa/billing/services/accountingSync/algapayAccounting';
import { findAdjustmentCreditNotes } from '@alga-psa/billing/services/accountingSync/adjustmentDocumentExportGuard';
import { enqueueCreditApplication, enqueueExternalPaymentPush, enqueueInvoiceAutoExport, enqueueInvoiceVoid } from '@alga-psa/billing/services/accountingSync/syncProducers';
import { WorkflowTaskSyncExceptionService } from '@alga-psa/billing/services/accountingSync/syncExceptionService';
import { runAccountingSyncCycle } from '@alga-psa/billing/services/accountingSync/accountingSyncCycleService';
import { updateAccountingSyncSettings } from '@alga-psa/billing/services/accountingSync/accountingSyncSettings';
import { SyncOperationsRepository } from '@alga-psa/billing/services/accountingSync/syncOperationsRepository';
import { drainRecordPaymentOps } from '@alga-psa/billing/services/accountingSync/paymentPushApplier';
import { applyExternalPaymentChange } from '@alga-psa/billing/services/accountingSync/paymentApplier';
import type { AccountingSyncCycleStats } from '@alga-psa/billing/services/accountingSync/accountingSync.types';
import type { SyncExceptionService } from '@alga-psa/billing/services/accountingSync/syncExceptions.types';
import type { AccountingExportAdapter } from '@alga-psa/types';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { describeWithDb } from '../../../test-utils/requireDb';
import { readAlgaPayPollHandle } from '../../../test-utils/algapay';
import { QboSimulator } from '@alga-psa/billing/testing/qboSimulator';
import { normalizeQboChange, QuickBooksOnlineAdapter } from '@alga-psa/billing/adapters/accounting/quickBooksOnlineAdapter';
import { QboClientService } from '@alga-psa/integrations/lib/qbo/qboClientService';
import { createClient, createTenant, createUser } from '../../../test-utils/testDataFactory';
import { getSecret } from '../../lib/utils/getSecret';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  finalizeInvoiceWithKnex, hardDeleteInvoice, unfinalizeInvoice,
} from '@alga-psa/billing/actions/invoiceModification';
import { voidInvoice, voidInvoiceInAlgaOnly } from '@alga-psa/billing/actions/voidInvoiceActions';
import { findAdjustmentVoidHold, hasAdjustmentCreditInAccounting } from '@alga-psa/billing/services/accountingSync/algapayAccounting';
import { reverseExternalPayment } from '@alga-psa/billing/services/accountingSync/recordExternalPayment';
import {
  expectRecordRefundRefused, expectRefundNoteProtected, expectReopenRefused, expectTransactionEditsRefused,
  expectVoidRefused, linkedRecordServices, tenantBooks,
  voidUnderLock,
} from '../../../test-utils/algapayLinkedRecords';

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
vi.mock('@enterprise/lib/payments', async () => ({
  SavedPaymentMethodService: undefined,
  AutopayService: (await import('../../../../ee/server/src/lib/payments/AutopayService')).AutopayService,
}));
vi.mock('../../../../ee/server/src/lib/temporal/invoiceAutopay', () => ({
  startInvoiceAutopay: vi.fn(async () => undefined),
  signalInvoiceAutopay: vi.fn(async () => true),
  signalProfileAutopayChanged: vi.fn(),
}));

const publishedWorkflowEvents: Array<{
  eventType: string;
  payload: Record<string, unknown>;
  ctx: Record<string, unknown>;
  idempotencyKey?: string;
}> = [];

const connectedQboByTenant = new Map<string, string>();

// One identity, tenant and flag for the staff server actions and the adjustment services.
const admission = vi.hoisted(() => ({ enabled: true, tenant: '' }));
const staff = vi.hoisted(() => ({
  user: null as any,
  engine: null as any,
  // Staff-action cases skip RBAC; adjustment cases use the real grants.
  allowAll: false,
}));

vi.mock('@alga-psa/core/server', async original => ({
  ...await original<object>(),
  featureFlagsAreDisabled: () => false,
  featureFlags: { isEnabled: async () => admission.enabled, evaluate: async () => ({
    status: 'evaluated', enabled: admission.enabled,
  }) },
}));

// T002 drives the real generic mutation actions and services against this
// database. While actionContext.db is set, auth resolves to its actor.
const actionContext = vi.hoisted(() => ({ db: null as unknown, tenant: '', actor: '' }));

vi.mock('@alga-psa/auth', async (importOriginal) => {
  const actual = await importOriginal<Record<string, any>>();
  return {
    ...actual,
    getSession: async (...args: any[]) => actionContext.db
      ? { user: { id: actionContext.actor, tenant: actionContext.tenant } }
      : actual.getSession(...args),
    // Without either identity, actions keep the real wrapper so runWithApiKeyUser supplies the user.
    withAuth: (action: any) => {
      const authenticated = actual.withAuth(action);
      return (...args: any[]) => {
        if (actionContext.db) {
          return action(
            { user_id: actionContext.actor, tenant: actionContext.tenant, user_type: 'internal' },
            { tenant: actionContext.tenant },
            ...args,
          );
        }
        return staff.user
          ? action(staff.user, { tenant: admission.tenant }, ...args)
          : authenticated(...args);
      };
    },
  };
});

vi.mock('@alga-psa/auth/rbac', async (importOriginal) => {
  const actual = await importOriginal<Record<string, any>>();
  return {
    ...actual,
    hasPermission: vi.fn(async (...args: any[]) =>
      actionContext.db || staff.allowAll ? true : actual.hasPermission(...args)),
  };
});
vi.mock('@alga-psa/db', async original => ({
  ...await original<object>(),
  createTenantKnex: async () => actionContext.db
    ? { knex: actionContext.db, tenant: actionContext.tenant }
    : { knex: db, tenant: admission.tenant },
  getConnection: async () => db,
}));

vi.mock('@alga-psa/billing/services/algapay/outboundServerFactory', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  createServerAlgaPayOutboundSyncEngine: vi.fn(async () => staff.engine),
}));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(),
  publishNonCatalogWorkflowEvent: vi.fn(),
  publishUnregisteredEventType: vi.fn(),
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

const accountingQbo = new Map<string, string>();
const restoreQboClient: Array<() => void> = [];
const unavailableQbo = new Set<string>();
const accountingXero = new Map<string, Record<string, { connectionId: string; xeroTenantId: string }>>();
const credentialLockProbes = new Map<string, { connectionId: string; heldLocks: number[] }>();

async function observeCredentialRead(tenant: string) {
  const probe = credentialLockProbes.get(tenant);
  if (!probe) return;
  const result = await db.raw(`
    SELECT count(*) AS count FROM pg_locks
    WHERE locktype = 'advisory' AND granted AND objsubid = 1
      AND ((classid::bigint << 32) | objid::bigint) IN (
        hashtextextended(?, 0), hashtextextended(?, 0)
      )
  `, [`${tenant}:billing-semantics`, `algapay:sync:${tenant}:${probe.connectionId}`]);
  probe.heldLocks.push(Number(result.rows[0].count));
}
vi.mock('@alga-psa/integrations/lib/qbo/qboClientService', async original => ({
  ...await original<object>(),
  getStoredQboCredentialsMap: vi.fn(async (tenant: string) => {
    await observeCredentialRead(tenant);
    if (unavailableQbo.has(tenant)) throw new Error('Synthetic credential read failure');
    const realmId = accountingQbo.get(tenant);
    return realmId ? { [realmId]: { realmId } } : {};
  }),
}));
vi.mock('@alga-psa/integrations/lib/xero/xeroClientService', async original => ({
  ...await original<object>(),
  getStoredXeroConnections: vi.fn(async (tenant: string) => {
    await observeCredentialRead(tenant);
    return accountingXero.get(tenant) ?? {};
  }),
}));
vi.mock('@enterprise/lib/billing/accountingSync/algapayAccounting', () =>
  import('../../../../ee/server/src/lib/billing/accountingSync/algapayAccounting'));

vi.mock('@enterprise/lib/billing/accountingSync/xeroAdjustmentProvider', () =>
  import('../../../../ee/server/src/lib/billing/accountingSync/xeroAdjustmentProvider'));

const adjustmentAccounting = (tenant: string) => db('accounting_sync_operations')
  .where({ tenant }).whereNotNull('algapay_effect_id').orderBy('operation');

function reportS20Evidence(scenario: string, records: object) {
  if (process.env.S20_REVIEW_EVIDENCE === '1') console.info('S20 evidence', JSON.stringify({ scenario, ...records }));
}

afterEach(() => {
  for (const restore of restoreQboClient.splice(0)) restore();
  vi.unstubAllEnvs();
  actionContext.db = null;
});

vi.mock('../../lib/auth/rbac', async (importOriginal) => {
  const actual = await importOriginal<Record<string, any>>();
  return {
    ...actual,
    hasPermission: async (...args: any[]) => actionContext.db ? true : actual.hasPermission(...args),
  };
});

wireLocalTestDbEnv();
vi.mock('@alga-psa/db/admin.js', async (importOriginal) => ({
  ...await importOriginal<object>(),
  getAdminConnection: async () => actionContext.db,
}));
vi.mock('@temporalio/activity', async (importOriginal) => ({
  ...await importOriginal<object>(),
  Context: { current: () => ({ log: { info() {}, warn() {}, error() {}, debug() {} }, heartbeat() {} }) },
}));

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
  const refundRequests: Array<{ key: string | null; body: string }> = [];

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
        fetch: async (url, init) => {
          if (init?.method === 'POST' && new URL(String(url)).pathname === '/v1/refunds') {
            refundRequests.push({ key: new Headers(init.headers).get('idempotency-key'), body: String(init.body) });
          }
          return fetch(url, init);
        },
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
    if (!await db.schema.hasColumn('accounting_sync_operations', 'algapay_effect_id')) {
      const admin = adjustmentTestAdmin();
      try {
        const require = createRequire(import.meta.url);
        const binding = require(
          '../../../../ee/server/migrations/20261229120000_bind_algapay_accounting_effects.cjs'
        ) as { up: (trx: Knex.Transaction) => Promise<void> };
        const index = require(
          '../../../../ee/server/migrations/20261229120100_index_algapay_accounting_effects.cjs'
        ) as { up: (conn: Knex) => Promise<void> };
        await admin.transaction(binding.up);
        await index.up(admin);
      } finally {
        await admin.destroy();
      }
    }
    const admin = adjustmentTestAdmin();
    try {
      const { rows } = await admin.raw(`
        SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
        WHERE conrelid = 'accounting_sync_operations'::regclass
          AND conname = 'accounting_sync_algapay_binding_check'
      `);
      if (!rows[0].definition.includes('algapay_unresolved')) {
        const require = createRequire(import.meta.url);
        const blocked = require(
          '../../../../ee/server/migrations/20261229120200_allow_blocked_algapay_accounting_destinations.cjs'
        ) as { up: (trx: Knex.Transaction) => Promise<void> };
        const validate = require(
          '../../../../ee/server/migrations/20261229120300_validate_blocked_algapay_accounting_destinations.cjs'
        ) as { up: (conn: Knex) => Promise<void> };
        await admin.transaction(blocked.up);
        await validate.up(admin);
      }
      if (!await admin.schema.hasTable('algapay_accounting_reconciliations')) {
        const migration = createRequire(import.meta.url)(
          '../../../../ee/server/migrations/20261230120000_add_algapay_accounting_reconciliation.cjs'
        ) as { up: (trx: Knex.Transaction) => Promise<void> };
        await admin.transaction(migration.up);
      }
    } finally {
      await admin.destroy();
    }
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
    staff.allowAll = false;
    staff.user = null;
    admission.enabled = true;
    publishedWorkflowEvents.length = 0;
    refundRequests.length = 0;
    admission.enabled = true;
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

  function adjustmentTestAdmin() {
    return knex({
      client: 'pg',
      connection: {
        host: process.env.DB_HOST,
        port: Number(process.env.DB_PORT),
        user: process.env.DB_USER_ADMIN || 'postgres',
        password: process.env.DB_PASSWORD_ADMIN,
        database: databaseName,
      },
      pool: { min: 0, max: 1 },
    });
  }

  let syntheticSequence = 9000;

  async function settledInvoice(paid: number, options: {
    submit?: boolean; mode?: 'refund' | 'repayment' | 'split'; accounting?: 'qbo' | 'xero'; requestAmount?: number;
    /** Keeps line tax on a submitted adjustment. */
    keepLineTax?: boolean;
    /** A catalogued service line, which keeps its tax rate. */
    serviceId?: string;
    /** Adds the invoice to another fixture's tenant and connection. */
    scope?: { tenant: string; connection: Awaited<ReturnType<typeof connectTenant>> };
    /** Publish and wire the payment so that a repayment of it can be dispatched. */
    repayable?: boolean;
  } = {}) {
    const { submit = false, mode = 'refund', accounting, requestAmount = paid, keepLineTax = false, serviceId, scope } = options;
    const { repayable = mode === 'repayment' } = options;
    const tenant = scope?.tenant ?? await createTenant(db, 'AlgaPay adjustment refund');
    admission.tenant = tenant;
    if (accounting === 'qbo') accountingQbo.set(tenant, 'company-a');
    if (accounting === 'xero') accountingXero.set(tenant, {
      'connection-a': { connectionId: 'connection-a', xeroTenantId: 'organisation-a' },
    });
    const connection = scope?.connection ?? await connectTenant(tenant);
    const { connectionId, remoteConnectionId, accessToken } = connection;
    const { invoiceId, clientId } = await createInvoice(tenant, { totalAmount: 50000 });
    const actor = await createUser(db, tenant);
    const [{ billing_profile_id: profileId }] = await db('client_billing_profiles')
      .insert({ tenant, client_id: clientId, name: 'Original profile', is_default: true }).returning('billing_profile_id');
    const tax = !submit || mode === 'refund' || keepLineTax ? 5000 : 0;
    const subtotal = 50000 - tax;
    await db('invoices').where({ tenant, invoice_id: invoiceId })
      .update({ billing_profile_id: profileId, invoice_type: 'standard', subtotal, tax });
    const [{ item_id: itemId }] = await db('invoice_charges').insert({
      tenant, invoice_id: invoiceId, description: 'Original service', quantity: 1,
      unit_price: subtotal, net_amount: subtotal, tax_amount: tax,
      total_price: 50000, tax_treatment: tax ? 'taxable' : 'non_taxable', is_taxable: tax > 0,
      ...((submit || serviceId) && tax ? { tax_region: 'TEST', tax_rate: 11.11 } : {}),
    }).returning('item_id');
    const { requestId, delegationId } = await publishDelegatedInvoice({
      tenant, connectionId, accessToken, invoiceId, amount: requestAmount,
      ...(repayable ? { repaymentProfile: { profileId, clientId } } : {}),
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
    if (repayable) {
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
    const externalReferenceResolver = repayable ? createAlgaPayExternalReferenceResolver(CONFIG) : undefined;
    /** The `alga-pay` flag as events, snapshots and the worker see it for this invoice. */
    const flag = { collectionEnabled: true };
    const engine = makeMoneyEngine({
      registry, isCollectionEnabled: async () => flag.collectionEnabled, externalReferenceResolver,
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
    return {
      tenant, connection, connectionId, accessToken, invoiceId, clientId, actor, profileId, itemId, requestId, delegationId,
      payment, registry, engine, source, sourceAllocation, remoteConnectionId, externalReferenceResolver, releaseFaults, flag,
    };
  }

  async function adjustmentFixture(
    paid: number, amount: number, mode: 'refund' | 'repayment' | 'split',
    /** Pass an object to add the adjustment to another fixture's tenant and connection. */
    submitOrScope: boolean | {
      submit: boolean; scope: { tenant: string; connection: Awaited<ReturnType<typeof connectTenant>> };
    } = false,
    accounting?: 'qbo' | 'xero', futureCreditMinor = 5000, requestAmount = paid,
    /**
     * Adjust the finalized charges before quoting. Passing it keeps line tax on submitted adjustments;
     * returning lines selects those instead of the single original line.
     */
    prepareCharge?: (charge: { tenant: string; invoiceId: string; itemId: string }) =>
      Promise<void | { lineId: string; gross: number }[]>,
    serviceId?: string,
    /** Publish and wire the payment so that a repayment of it can be dispatched. */
    repayable = mode === 'repayment',
  ) {
    const { submit, scope } = typeof submitOrScope === 'object' ? submitOrScope : { submit: submitOrScope, scope: undefined };
    const {
      tenant, connection, connectionId, remoteConnectionId, accessToken, invoiceId, clientId, actor, profileId, itemId,
      requestId, delegationId, payment, registry, engine, source, sourceAllocation, externalReferenceResolver, releaseFaults,
      flag,
    } = await settledInvoice(paid, {
      submit, mode, accounting, requestAmount, keepLineTax: Boolean(prepareCharge), serviceId, scope, repayable,
    });
    const ledger = algapayAdjustmentTables(db, tenant);
    const credit = mode === 'split' ? futureCreditMinor : 0;
    const gross = amount + credit;
    const user: IUserWithRoles = { ...(await db('users').where({ tenant, user_id: actor }).first()), roles: [] };
    const roleId = randomUUID();
    async function grantRecovery() {
      await db('roles').insert({ tenant, role_id: roleId, role_name: roleId, msp: true });
      await db('user_roles').insert({ tenant, role_id: roleId, user_id: actor });
      for (const [resource, action] of [['algapay', 'refund'], ['credit', 'create']]) {
        const [permission] = await db('permissions').insert({ tenant, resource, action, msp: true }).returning('permission_id');
        await db('role_permissions').insert({ tenant, role_id: roleId, permission_id: permission.permission_id });
      }
    }

    if (submit) await grantRecovery();

    /** `another` is a further adjustment of the same payment, on the charge as it now stands. */
    async function submitAdjustment(another?: { mode: 'refund' | 'repayment'; amount: number }) {
      const next = another ?? { mode, amount };
      const total = another?.amount ?? gross;
      const selected = (!another && await prepareCharge?.({ tenant, invoiceId, itemId })) ||
        [{ lineId: itemId, gross: total }];
      const common = {
        source: { invoiceId, connectionId, paymentId: source.payment_id, allocationId: payment.allocation_id },
        gross: total, cash: next.amount, futureCredit: another ? 0 : credit, reason: 'Synthetic adjustment',
      };
      const input = next.mode === 'repayment' ? { ...common, mode: next.mode } : {
        ...common, mode: next.mode,
        selection: { kind: 'lines' as const, lines: selected.map(line => ({ ...line, kind: 'gross' as const })) },
      };
      const quote = await db.transaction(trx => quoteAlgaPayAdjustmentForInput(trx, tenant, input, 'USD'));
      expect(quote.kind, JSON.stringify(quote)).toBe('quoted');
      if (quote.kind !== 'quoted') throw new Error('Expected an adjustment quote');
      const result = await submitAlgaPayAdjustment(user, tenant, {
        ...input, expectedQuoteRevision: quote.quote.version, submissionKey: randomUUID(),
      });
      expect(result.kind, JSON.stringify(result)).toBe('reserved');
      if (result.kind !== 'reserved') throw new Error('Expected an accepted adjustment');
      const match = { adjustment_id: result.adjustmentId };
      const adjustment = (await ledger.adjustments().findOne(match))!;
      const leg = (await ledger.legs().findOne({ ...match, kind: 'cash' }))!;
      const creditLeg = await ledger.legs().findOne({ ...match, kind: 'credit' }) ?? null;
      const attempt = (await ledger.attempts().findOne({ ...match, leg_id: leg.leg_id }))!;
      const command = await db('algapay_command_outbox').where({ tenant, command_id: attempt.command_id }).first();
      return { adjustment, leg, creditLeg, command, attempt, payload: command.payload };
    }

    async function seedAdjustment(cashAmount = amount, futureCredit = credit, adjustmentMode = mode) {
      const total = cashAmount + futureCredit;
      const amounts = (value: number) => {
        // The stored cash residual owns one cent of tax and discount.
        const residual = accounting && value >= 10000 ? 1 : 0;
        const tax = value / 10 + residual;
        return {
          gross_minor: value,
          discounted_base_minor: value - tax,
          tax_minor: tax,
          discount_minor: value / 20 + residual,
        };
      };
      const componentMoney = (value: number) => ({
        ...amounts(value),
        tax_components: [{ taxId: 'original_sales_tax', taxCode: 'sales_tax', amount: amounts(value).tax_minor }],
        accounting_dimensions: {
          pricing: 'inclusive', taxTreatment: 'taxable', revenueAccountId: 'sales', department: 'services',
          ...(serviceId ? { serviceId } : {}),
        },
      });
      const [adjustment] = await ledger.adjustments().insert({
        ...amounts(total),
        ...(adjustmentMode === 'repayment' ? { discounted_base_minor: 0, tax_minor: 0, discount_minor: 0 } : {}),
        connection_id: connectionId, source_invoice_id: invoiceId, source_payment_id: source.payment_id,
        source_transaction_id: payment.transaction_id, source_allocation_id: payment.allocation_id,
        client_id: clientId, billing_profile_id: profileId, currency_code: 'USD', mode: adjustmentMode,
        actor_user_id: actor, reason: 'Synthetic adjustment', cash_minor: cashAmount, credit_minor: futureCredit,
        submission_key: randomUUID(), payload_fingerprint: 'test', quote_version: 'test',
      });
      const adjustment_id = adjustment.adjustment_id;
      const legData = { adjustment_id, connection_id: connectionId, billing_profile_id: profileId };
      const [leg] = await ledger.legs().insert({ ...legData, kind: 'cash', reserved_minor: cashAmount });
      const creditLeg = futureCredit ? (await ledger.legs().insert({ ...legData, kind: 'credit', reserved_minor: futureCredit }))[0] : null;
      if (adjustmentMode !== 'repayment') {
        const [component] = await ledger.components().insert({
          ...componentMoney(total),
          adjustment_id, source_invoice_id: invoiceId, source_item_id: itemId, quantity: 1,
        });
        await ledger.componentAllocations().insert([
          { ...componentMoney(cashAmount), adjustment_id, component_id: component.component_id, leg_id: leg.leg_id },
          ...(creditLeg ? [{
            ...componentMoney(futureCredit), adjustment_id, component_id: component.component_id, leg_id: creditLeg.leg_id,
          }] : []),
        ]);
      }

      const payload = {
        version: 1, invoice_id: invoiceId, payment_id: payment.payment_id,
        original_transaction_id: payment.transaction_id, amount: cashAmount, currency: 'USD',
        reason: adjustment.reason, initiator_reference: leg.leg_id,
      };
      const { command } = await syncStore.connectionTransaction(tenant, connectionId, tx => tx.insertCommand(tenant, {
        connectionId, delegationId, operation: 'refund.create', idempotencyKey: leg.leg_id, payload,
      }));
      const [attempt] = await ledger.attempts().insert({
        adjustment_id, leg_id: leg.leg_id, connection_id: connectionId,
        attempt_number: 1, command_id: command.command_id,
      });
      if (creditLeg) {
        await ledger.attempts().insert({
          adjustment_id, leg_id: creditLeg.leg_id, connection_id: connectionId, attempt_number: 1,
        });
      }
      return { adjustment, leg, creditLeg, command, attempt, payload };
    }

    const { adjustment, leg, creditLeg, command, attempt, payload } = await (submit ? submitAdjustment() : seedAdjustment());
    const adjustment_id = adjustment.adjustment_id;
    const creditAttempt = creditLeg && await ledger.attempts().latest(adjustment_id, creditLeg.leg_id);
    const issuance = !submit && creditLeg && creditAttempt ? await issueRefundCredit(db, {
      tenant, adjustmentId: adjustment_id, legId: creditLeg.leg_id, attemptId: creditAttempt.attempt_id,
    }) : null;

    // An already available credit for the same customer/profile must survive untouched.
    if (!submit) {
      const [grant] = await db('transactions').insert({
        tenant, client_id: clientId, billing_profile_id: profileId, currency_code: 'USD',
        amount: 1234, type: 'credit_issuance', status: 'completed',
      }).returning('transaction_id');
      await db('credit_tracking').insert({
        tenant, client_id: clientId, billing_profile_id: profileId, currency_code: 'USD',
        transaction_id: grant.transaction_id, amount: 1234, remaining_amount: 1234,
      });
    }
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
    async function providerRefund({
      refundAmount = amount,
      idempotencyKey = leg.leg_id,
      initiatorReference = idempotencyKey === leg.leg_id ? leg.leg_id : undefined,
    }: { refundAmount?: number; idempotencyKey?: string; initiatorReference?: string } = {}) {
      return makeClientFactory()(accessToken, { writerGeneration: 1 }).createRefund({
        payment_id: payment.payment_id, amount: refundAmount, currency: 'USD',
        reason: adjustment.reason,
        ...(initiatorReference ? { initiator_reference: initiatorReference } : {}),
      }, { idempotencyKey });
    }
    async function deliver(
      refund: Omit<Refund, 'external_reference' | 'request_id'> & { external_reference: string | null; request_id: string | null },
      status: 'succeeded' | 'failed' = 'succeeded',
      route = { tenant, connectionId },
      rollback = false,
      occurredAt = host.clock.now().toISOString(),
      replayIdentity?: Pick<AlgaPayEventEnvelope, 'event_id' | 'sequence'>,
    ) {
      const event: AlgaPayEventEnvelope = {
        ...(replayIdentity ?? { event_id: randomUUID(), sequence: ++syntheticSequence }), schema_version: ALGAPAY_SCHEMA_VERSION, revision: 1,
        occurred_at: occurredAt, type: `refund.${status}`,
        request_id: refund.request_id, external_reference: refund.external_reference,
        payload: {
          refund_id: refund.refund_id, transaction_id: refund.transaction_id, allocation_id: refund.allocation_id,
          original_transaction_id: refund.original_transaction_id, payment_id: refund.payment_id,
          amount: refund.amount, currency: refund.currency, reason: refund.reason, status,
        },
      };
      const callbacks: Array<() => Promise<void>> = [];
      const accountingConnections = status === 'succeeded' ? await prepareAdjustmentAccounting(route.tenant) : undefined;
      const outcome = await syncStore.connectionTransaction(route.tenant, route.connectionId, async tx => {
        await tx.insertEventInbox(route.tenant, {
          connection_id: route.connectionId, event_id: event.event_id, sequence: event.sequence,
          schema_version: 1, event_type: event.type, external_reference: event.external_reference,
          request_id: event.request_id, request_revision: event.revision,
          occurred_at: new Date(event.occurred_at), payload: event.payload, status: 'received', applied_at: null,
        });
        const result = await registry.resolveEventHandler(event.type)!({
          ...route, event, tx, accountingConnections, clock: () => host.clock.now(), externalReferenceResolver,
          collectionEnabled: flag.collectionEnabled,
          onAfterCommit: callback => { callbacks.push(callback); },
        });
        if (result && (result.status === 'applied' || result.status === 'ignored' || result.status === 'quarantined')) {
          await tx.updateEventInboxStatus(route.tenant, route.connectionId, event.event_id, result.status,
            result.status === 'quarantined' ? null : host.clock.now());
        }
        if (rollback) throw new Error('Synthetic refund transaction rollback');
        return result;
      });
      for (const callback of callbacks) await callback();
      return outcome;
    }
    const payments = () => db('invoice_payments').where({ tenant, invoice_id: invoiceId }).orderBy('payment_id');
    const effects = () => ledger.effects().findMany({ leg_id: leg.leg_id });
    const invoice = () => db('invoices').where({ tenant, invoice_id: invoiceId }).first();
    const cashCommands = () => db('algapay_command_outbox')
      .where({ tenant, connection_id: connectionId, operation: 'refund.create' }).orderBy('command_id');
    return {
      tenant, connection, connectionId, invoiceId, itemId, clientId, profileId, delegationId, source, sourceAllocation, payment, engine, issuance, submitAdjustment,
      adjustment, creditLeg, creditAttempt, user, roleId, requestId, grantRecovery,
      ledger, leg, attempt, commandQuery, ack, providerRefund, deliver, payments, effects, invoice, cashCommands,
      credits, originalCredit, seedAdjustment, actor, remoteConnectionId, accessToken, releaseFaults, flag,
      processor: () => makeClientFactory()(accessToken, { writerGeneration: 1 }),
    };
  }

  async function recordRecoveryEvidence(f: AdjustmentFixture, scenario: string, phase: string, result?: unknown) {
    if (process.env.S16_EVIDENCE !== '1') return;
    const ids = { adjustment_id: f.adjustment.adjustment_id };
    const [payments, invoice, credits, attempts, legs, effects, commands, reviews, connection] = await Promise.all([
      f.payments(), f.invoice(), f.credits(), f.ledger.attempts().findMany(ids, { column: 'attempt_number' }),
      f.ledger.legs().findMany(ids), f.ledger.effects().findMany(ids), f.cashCommands().orderBy('created_at'),
      db('algapay_reconciliation_discrepancies').where({ tenant: f.tenant, connection_id: f.connectionId })
        .andWhere(query => query.where({ invoice_id: f.invoiceId })
          .orWhere({ original_transaction_id: f.sourceAllocation.transaction_id }))
        .select('dedupe_key', 'status', 'transaction_id', 'original_transaction_id', 'allocation_id', 'history'),
      db('algapay_connections').where({ tenant: f.tenant, connection_id: f.connectionId }).first('status'),
    ]);
    const netPaid = payments.reduce((sum, row) => sum + Number(row.amount), 0);
    const totalAmount = Number(invoice.total_amount);
    const creditApplied = Number(invoice.credit_applied ?? 0);
    const capacity = await db.transaction(async trx => {
      const [{ state }] = await inspectAlgaPayAdjustmentSettlements(trx, f.tenant, f.invoiceId);
      return { ...calculateSettlementCapacity(state, 'credit'), components: state.priorCorrections };
    }).catch(error => ({ unavailable: error.message }));
    console.log('S16_EVIDENCE ' + JSON.stringify({
      scenario, phase, database: databaseName, tenant: f.tenant, invoiceId: f.invoiceId, ...ids,
      connectionId: f.connectionId, connectionStatus: connection.status,
      result, totalAmount, netPaid, creditApplied, amountDue: computeBalanceDue({ totalAmount, totalPaid: netPaid, creditApplied }),
      reversalCount: payments.filter(row => Number(row.amount) < 0).length,
      payments: payments.map(({ payment_id, amount }) => ({ payment_id, amount })),
      credits: credits.map(({ credit_id, transaction_id, refund_origin_leg_id, amount, remaining_amount }) =>
        ({ credit_id, transaction_id, refund_origin_leg_id, amount, remaining_amount })),
      legs: legs.map(({ leg_id, replaces_leg_id, kind, state, reserved_minor }) =>
        ({ leg_id, replaces_leg_id, kind, state, reserved_minor })),
      attempts: attempts.map(({ attempt_id, leg_id, attempt_number, state, command_id, lease_token, lease_expires_at, outcome_evidence }) =>
        ({ attempt_id, leg_id, attempt_number, state, command_id, lease_token, lease_expires_at, outcome_evidence })),
      effects, reviews, capacity,
      commands: commands.map(({ command_id, idempotency_key, payload, status, attempt_count, last_error_code, updated_at }) =>
        ({ command_id, idempotency_key, payload, status, attempt_count, last_error_code, updated_at })),
      providerRequests: refundRequests,
    }));
  }

  /** A confirmed refund posted through the real event path, ready for generic mutation. */
  async function postedAdjustment(paid: number, amount: number, mode: 'refund' | 'repayment') {
    const f = await adjustmentFixture(paid, amount, mode);
    const refund = await f.providerRefund();
    await f.ack(refund);
    await f.engine.pollEvents(f.tenant, f.connectionId);
    const actor = await createUser(db, f.tenant);
    Object.assign(actionContext, { db, tenant: f.tenant, actor });
    const reversal = (await f.effects()).find(effect => effect.effect_kind === 'cash_reversal')!;
    const consumed = (await f.effects()).find(effect => effect.effect_kind === 'consumed_adjustment');
    expect(Boolean(consumed)).toBe(mode === 'refund');
    return { ...f, actor, reversal, consumed, noteId: consumed?.consumed_credit_note_invoice_id as string };
  }

  describe('T002 linked AlgaPay corrections refuse generic mutation (cash)', () => {
    afterAll(() => {
      actionContext.db = null;
    });

    const spendable = async (tenant: string) => Number((await db('credit_tracking')
      .where({ tenant }).sum('remaining_amount as total').first())!.total);

    it('protects a consumed note and its source, including unfinalize then finalize', async () => {
      const f = await postedAdjustment(50000, 10000, 'refund');
      expect(f.noteId).toEqual(expect.any(String));
      const credit = await spendable(f.tenant);
      const [other] = await db('client_billing_profiles')
        .insert({ tenant: f.tenant, client_id: f.clientId, name: 'Other profile', is_default: false })
        .returning('billing_profile_id');

      await expectRefundNoteProtected(db, f.tenant, f.actor, f.noteId, other.billing_profile_id);
      await expectVoidRefused(db, f.tenant, f.actor, f.invoiceId, 'linked_adjustment_source');
      await expectReopenRefused(db, f.tenant, f.actor, f.invoiceId);

      const before = await tenantBooks(db, f.tenant);
      expect(await unfinalizeInvoice(f.noteId)).toHaveProperty('actionError');
      await expect(finalizeInvoiceWithKnex(f.noteId, db, f.tenant, null, { internalValidation: true }))
        .rejects.toThrow('already finalized');
      expect(await tenantBooks(db, f.tenant)).toEqual(before);

      // A note reopened before these guards existed must not issue credit on finalize,
      // including one written by a pod that predates the link column.
      await db('invoices').where({ tenant: f.tenant, invoice_id: f.noteId })
        .update({ finalized_at: null, status: 'draft' });
      await db('algapay_adjustment_effects').where({ tenant: f.tenant, effect_id: f.consumed!.effect_id })
        .update({ consumed_credit_note_invoice_id: null });
      await expect(finalizeInvoiceWithKnex(f.noteId, db, f.tenant, null, { internalValidation: true }))
        .rejects.toThrow('AlgaPay refund correction');
      expect(await hardDeleteInvoice(f.noteId)).toHaveProperty('actionError');
      expect(await spendable(f.tenant)).toBe(credit);
      expect(await db('credit_tracking').where({ tenant: f.tenant })).toHaveLength(before.credit_tracking.length);
    }, 60_000);

    it('refuses to void a source whose payments net to zero, and one still in progress', async () => {
      const full = await postedAdjustment(50000, 50000, 'refund');
      await expectVoidRefused(db, full.tenant, full.actor, full.invoiceId, 'linked_adjustment_source');

      const pending = await adjustmentFixture(50000, 10000, 'refund');
      expect(await voidUnderLock(db, pending.tenant, pending.invoiceId))
        .toMatchObject({ ok: false, code: 'linked_adjustment_source' });
      expect(await pending.invoice()).toMatchObject({ status: expect.not.stringMatching('cancelled') });
    }, 60_000);

    it('allows voiding a source whose only adjustment is a settled repayment', async () => {
      const f = await postedAdjustment(50000, 50000, 'repayment');
      expect(await findLocalVoidBlocker(db, f.tenant, await f.invoice())).toBeNull();
      await expectReopenRefused(db, f.tenant, f.actor, f.invoiceId);
      expect(await voidInvoice(f.invoiceId, 'Void after repayment')).toEqual({ success: true });
      expect(await f.invoice()).toMatchObject({ status: 'cancelled' });
    }, 60_000);

    it('still deletes a whole tenant that holds linked corrections', async () => {
      const f = await postedAdjustment(50000, 10000, 'refund');
      const survivor = await postedAdjustment(50000, 10000, 'refund');
      const kept = await tenantBooks(db, survivor.tenant);
      actionContext.db = db;

      // A literal specifier here would make Nx build the EE worker as a server dependency.
      const { deleteTenantData } = await import(fileURLToPath(new URL(
        '../../../../ee/temporal-workflows/src/activities/tenant-deletion-activities.ts', import.meta.url)));
      expect(await deleteTenantData(f.tenant, randomUUID())).toMatchObject({ success: true });

      for (const table of ['invoices', 'transactions', 'algapay_adjustment_effects', 'algapay_adjustments']) {
        expect(await db(table).where({ tenant: f.tenant })).toHaveLength(0);
      }
      expect(await tenantBooks(db, survivor.tenant)).toEqual(kept);
    }, 120_000);

    it('refuses to record a refund outside AlgaPay on a source invoice, posted or in progress', async () => {
      for (const f of [
        await postedAdjustment(50000, 10000, 'refund'),
        await postedAdjustment(50000, 50000, 'repayment'),
        await adjustmentFixture(50000, 10000, 'refund'),
      ]) {
        await expectRecordRefundRefused(db, f.tenant, f.actor, f.invoiceId);
      }
    }, 60_000);

    it('refuses generic reversal of linked payments and transactions', async () => {
      const f = await postedAdjustment(50000, 10000, 'refund');
      const before = await tenantBooks(db, f.tenant);

      for (const paymentId of [f.source.payment_id, f.reversal.reversal_payment_id!]) {
        expect(await reverseExternalPayment(db, f.tenant, {
          invoiceId: f.invoiceId, amount: 1000, provider: 'quickbooks', referenceNumber: `reversal:${randomUUID()}`,
          transactionMetadata: { reversed_payment_row: paymentId },
        })).toMatchObject({ success: false, errorCode: 'linked_adjustment_payment' });
      }

      const sourceTransaction = await db('transactions')
        .where({ tenant: f.tenant, invoice_id: f.invoiceId, type: 'payment' }).first();
      const linked = [sourceTransaction.transaction_id, f.reversal.transaction_id, f.consumed!.transaction_id];
      // Source payment ledger row, refund reversal and consumed offset.
      await expectTransactionEditsRefused(db, f.tenant, f.actor, linked as string[]);
      const [unrelated] = await db('transactions').insert({
        tenant: f.tenant, client_id: f.clientId, type: 'credit_issuance', status: 'completed',
        currency_code: 'USD', amount: 100,
      }).returning('transaction_id');
      const { financial, ctx } = linkedRecordServices(db, f.tenant, f.actor);
      for (const operation of ['approve', 'reject', 'reverse'] as const) {
        const { data } = await financial.bulkTransactionOperation(
          { operation, transaction_ids: linked } as any, ctx);
        expect(data).toMatchObject({ successful: 0, failed: linked.length });
      }
      const after = await tenantBooks(db, f.tenant);
      expect({ ...after, transactions: after.transactions.filter(row => row.transaction_id !== unrelated.transaction_id) })
        .toEqual(before);

      const { data } = await financial.bulkTransactionOperation(
        { operation: 'reverse', transaction_ids: [f.consumed!.transaction_id, unrelated.transaction_id] } as any, ctx);
      expect(data).toMatchObject({ successful: 1, failed: 1 });
    }, 60_000);

    it.each(['deleted', 'edited'] as const)(
      'records an exception and continues when the accounting copy of a linked payment is %s',
      async (kind) => {
        const f = await postedAdjustment(50000, 10000, 'refund');
        const externalId = `qbo-${randomUUID()}`;
        const externalInvoiceId = `qbo-inv-${randomUUID()}`;
        const realm = 't002-realm';
        const ledger = new SyncMappingLedger(db, f.tenant, 'quickbooks_online');
        await ledger.insert({
          algaEntityType: 'invoice', algaEntityId: f.invoiceId, externalEntityId: externalInvoiceId,
          targetRealm: realm, syncStatus: 'synced', metadata: {},
        });
        await ledger.insert({
          algaEntityType: 'invoice_payment', algaEntityId: f.source.payment_id, externalEntityId: externalId,
          targetRealm: realm, syncStatus: 'synced',
          metadata: {
            sync_token: '1',
            allocations: [{ invoiceId: f.invoiceId, externalInvoiceId, amountCents: 50000,
              algaPaymentId: f.source.payment_id }],
          },
        });
        const exceptions = createRecordingExceptionService();
        const stats = createEmptySyncStats();
        const before = await tenantBooks(db, f.tenant);
        const mapping = () => ledger.findByExternalId('invoice_payment', externalId, realm);
        const mapped = await mapping();

        await expect(applyExternalPaymentChange({
          knex: db, tenantId: f.tenant, adapterType: 'quickbooks_online', targetRealm: realm,
          ledger, exceptions: exceptions.service, stats,
        } as any, {
          externalId,
          deleted: kind === 'deleted',
          syncToken: '2',
          payload: {
            TotalAmt: 100, CurrencyRef: { value: 'USD' },
            Line: [{ Amount: 100, LinkedTxn: [{ TxnType: 'Invoice', TxnId: externalInvoiceId }] }],
          },
        } as any)).resolves.toBeUndefined();

        expect(exceptions.recorded).toEqual([expect.objectContaining({
          entityId: externalId,
          context: expect.objectContaining({ reason: 'linked_adjustment_payment' }),
        })]);
        expect(stats).toMatchObject({ paymentsReversed: 0, paymentsApplied: 0, exceptionsCreated: 1 });
        expect(await tenantBooks(db, f.tenant)).toEqual(before);
        expect(await mapping()).toEqual(mapped);
      }, 60_000);

    it('backfills consumed notes on a populated database and keeps both tenant edges enforced', async () => {
      const f = await postedAdjustment(50000, 10000, 'refund');
      const other = await postedAdjustment(50000, 10000, 'refund');
      const load = createRequire(import.meta.url);
      const directory = fileURLToPath(new URL('../../../migrations/', import.meta.url));
      const columns = load(path.join(directory, '20270101001000_protect_algapay_linked_corrections.cjs'));
      const validate = load(path.join(directory, '20270101001100_validate_algapay_linked_corrections.cjs'));
      const admin = knex({
        client: 'pg',
        connection: {
          host: process.env.DB_HOST || '127.0.0.1',
          port: Number(process.env.DB_PORT || 5432),
          user: process.env.DB_USER_ADMIN || 'postgres',
          password: await getSecret('postgres_password', 'DB_PASSWORD_ADMIN', 'postpass123'),
          database: databaseName,
        },
      });
      const linkedNotes = () => admin('algapay_adjustment_effects')
        .whereNotNull('consumed_credit_note_invoice_id').orderBy('effect_id')
        .select('effect_id', 'consumed_credit_note_invoice_id');
      try {
        // Earlier cases leave a deliberately unlinked row behind; restore it first.
        await admin.raw(`
          UPDATE algapay_adjustment_effects e SET consumed_credit_note_invoice_id =
            (t.metadata->>'algapay_consumed_credit_note_id')::uuid
          FROM transactions t WHERE t.tenant = e.tenant AND t.transaction_id = e.transaction_id
            AND e.effect_kind = 'consumed_adjustment'
            AND EXISTS (SELECT 1 FROM invoices i WHERE i.tenant = e.tenant
              AND i.invoice_id::text = t.metadata->>'algapay_consumed_credit_note_id')
        `);
        const written = await linkedNotes();
        expect(written).toEqual(expect.arrayContaining([
          { effect_id: f.consumed!.effect_id, consumed_credit_note_invoice_id: f.noteId },
        ]));

        await validate.down(admin);
        await admin.transaction(columns.down);
        await admin.transaction(columns.up);
        await validate.up(admin);
        expect(await linkedNotes()).toEqual(written);

        const effect = () => admin('algapay_adjustment_effects')
          .where({ tenant: f.tenant, effect_id: f.consumed!.effect_id });
        await expect(effect().update({ consumed_credit_note_invoice_id: other.noteId }))
          .rejects.toThrow('algapay_adj_effect_consumed_note_fk');
        const { rows } = await admin.raw(
          "SELECT indexdef FROM pg_indexes WHERE indexname = 'algapay_adj_consumed_note_ux'");
        expect(rows[0].indexdef).toContain('UNIQUE INDEX');
      } finally {
        await admin.destroy();
      }
    }, 120_000);
  });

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
    const refund = await beginRefundRecovery(f, true);

    await expect(f.deliver({ ...refund, request_id: null, external_reference: null })).resolves.toEqual({ status: 'ignored' });
    expect(await f.payments()).toEqual([f.source]);
    expect(await f.effects()).toEqual([]);
    expect(Number((await f.invoice()).credit_applied)).toBe(0);
    expect(await db('algapay_transaction_identities').where({
      tenant: f.tenant, transaction_id: refund.transaction_id,
    }).first()).toMatchObject({
      delegation_id: f.delegationId, transaction_kind: 'refund_awaiting_identity', applied_at: null,
    });
    await replayRefundAcknowledgment(f);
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

  it('posts a genuinely unmatched refund with no envelope route once and holds it for review', async () => {
    const f = await adjustmentFixture(50000, 10000, 'refund', false, 'qbo');
    await f.commandQuery().update({ status: 'in_flight' });
    const refund = await f.providerRefund({ refundAmount: 5000, idempotencyKey: randomUUID() });

    await expect(f.deliver({ ...refund, request_id: null, external_reference: null })).resolves.toEqual({ status: 'applied' });
    await expect(f.deliver({ ...refund, request_id: null, external_reference: null })).resolves.toEqual({ status: 'applied' });
    expect((await f.payments()).map(row => Number(row.amount)).sort((a, b) => a - b)).toEqual([-5000, 50000]);
    expect(await adjustmentAccounting(f.tenant)).toHaveLength(0);
    expect(await f.effects()).toEqual([]);
    expect(Number((await f.invoice()).credit_applied)).toBe(0);
    expect(await f.ledger.legs().findOne({ leg_id: f.leg.leg_id })).toMatchObject({ state: 'reserved' });
    expect(await db('algapay_reconciliation_discrepancies').where({
      tenant: f.tenant, dedupe_key: `external_refund:${refund.transaction_id}`,
    }).first()).toMatchObject({ status: 'open', conflict_kind: 'other', invoice_id: f.invoiceId });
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
    const discrepancy = await db('algapay_reconciliation_discrepancies').where({
      tenant: f.tenant, connection_id: f.connectionId, original_transaction_id: refund.original_transaction_id, conflict_kind: 'identity',
    }).first();
    expect(discrepancy).toMatchObject({
      conflict_kind: 'identity', status: 'open', invoice_id: f.invoiceId, transaction_id: null,
      history: [expect.objectContaining({ metadata: expect.objectContaining({
        bound_to_failed_refund: false, observed_transaction_id: refund.transaction_id,
      }) })],
    });
    expect(await f.cashCommands()).toHaveLength(1);
  });

  async function repaymentHold(f: AdjustmentFixture) {
    return (await syncStore.findDelegationById(f.tenant, f.delegationId))!;
  }

  async function expectRepaymentHeld(f: AdjustmentFixture, outstanding: number) {
    const delegation = await repaymentHold(f);
    expect(delegation).toMatchObject({ hosted_url: null, coordination_state: {
      repayment_hold_adjustment_id: f.adjustment.adjustment_id,
      repayment_outstanding_minor: outstanding,
      repayment_remote_status: null,
    } });
    expect(await verifyDirectDelegatedCollection(db, f.tenant, f.invoiceId)).toBeNull();
    expect(await getAlgaPayInvoiceEmailCollection(db, f.tenant, f.invoiceId, 'reminder')).toMatchObject({
      balanceDue: outstanding, reason: 'reconciliation_required',
    });
  }

  it.each(['event', 'snapshot'] as const)('T019 late %s success of a repayment refund holds collection like a normal success', async path => {
    const f = await adjustmentFixture(50000, 7500, 'repayment');
    await f.grantRecovery();
    const refund = await f.providerRefund();
    await f.ack(refund);
    expect(await f.deliver(refund, 'failed')).toMatchObject({ status: 'applied' });
    expect((await repaymentHold(f)).coordination_state?.repayment_hold_adjustment_id).toBeFalsy();
    const post = () => path === 'event' ? f.deliver(refund) : f.engine.repairFromSnapshot(f.tenant, f.connectionId);
    await post();
    await post();
    await f.engine.repairFromSnapshot(f.tenant, f.connectionId);

    await expectRepaymentHeld(f, 7500);
    expect((await repaymentHold(f)).coordination_state).toMatchObject({
      reconciliation_required: true, pending_action: 'reconciliation_required',
    });
    expect(await paymentAmounts(f)).toEqual([-7500, 50000]);
    await expectBalances(f, 42500, 0, 1234, 7500); // 1234 is the customer's untouched prior credit.
    // No price correction, and no accounting-bearing cash effect for a late success.
    expect(await f.effects()).toEqual([]);
    expect(await db('invoices').where({ tenant: f.tenant, client_id: f.clientId, invoice_type: 'credit_note' })).toEqual([]);
    expect(await externalReviews(f)).toEqual([]);
    expect(await refundPayoutReviews(f)).toMatchObject([
      { status: 'open', dedupe_key: `refund_contradictory_success:${f.attempt.attempt_id}` },
    ]);
    const direct = await enableDirectMandate(f);
    await direct.expectBlocked();
    for (const recover of [retry, convert, release]) {
      expect(await recover(f)).toMatchObject({ kind: 'rejected' });
    }
    expect(await f.cashCommands()).toHaveLength(1);
    expect(refundRequests).toHaveLength(1);
  }, 40_000);

  it.each(['retry first', 'late original first'] as const)(
    'T019 second payout on a repayment leg holds both amounts (%s)', async order => {
      const f = await adjustmentFixture(50000, 7500, 'repayment');
      await f.grantRecovery();
      const original = await failCash(f);
      const successor = await dispatchCashRetry(f, original);
      // The retry's rows carry the repayment request's opaque reference, not the synthetic failure's.
      const { payload } = await f.cashCommands().where({ command_id: successor.attempt.command_id }).first();
      const retried = { ...successor.refund, external_reference: payload.remote_external_reference };
      const [first, second] = order === 'retry first' ? [retried, original] : [original, retried];
      expect(await f.deliver(first)).toMatchObject({ status: 'applied' });
      await expectRepaymentHeld(f, 7500);
      expect(await f.deliver(second)).toMatchObject({ status: 'applied' });
      expect(await f.deliver(second)).toMatchObject({ status: 'applied' });

      await expectRepaymentHeld(f, 15000);
      expect(await paymentAmounts(f)).toEqual([-7500, -7500, 50000]);
      await expectBalances(f, 35000, 0, 1234, 15000);
      expect(await f.effects()).toMatchObject([
        { effect_kind: 'cash_reversal', attempt_id: successor.attempt.attempt_id, amount_minor: '7500' },
      ]);
      expect(await externalReviews(f)).toEqual([]);
      const reviews = await refundPayoutReviews(f);
      expect(reviews).toHaveLength(order === 'retry first' ? 1 : 2);
      expect(reviews.every(review => review.status === 'open')).toBe(true);
      expect(await f.cashCommands()).toHaveLength(2);
    }, 40_000);

  it('T019 replays an acknowledgment and accepts a matching snapshot under a retired repayment request', async () => {
    const f = await adjustmentFixture(50000, 7500, 'repayment');
    expect((await f.engine.dispatchOutbox(f.tenant, f.connectionId, { operations: ['refund.create'] })).succeeded).toBe(1);
    const refund = await f.providerRefund();
    await f.engine.pollEvents(f.tenant, f.connectionId);
    await f.engine.dispatchOutbox(f.tenant, f.connectionId, { operations: ['payment_request.read_status'] });
    const user: IUserWithRoles = { ...(await db('users').where({ tenant: f.tenant, user_id: f.actor }).first()), roles: [] };
    await grantRepaymentRelease(f.tenant, user.user_id);
    expect(await releaseAlgaPayRepayment(db, user, f.tenant, {
      adjustmentId: f.adjustment.adjustment_id, expectedRevision: (await repaymentHold(f)).revision,
    })).toMatchObject({ status: 'queued' });
    expect(await f.engine.dispatchOutbox(f.tenant, f.connectionId, { operations: ['payment_request.release_repayment'] }))
      .toMatchObject({ succeeded: 1 });
    const released = await repaymentHold(f);
    expect(released.remote_request_id).not.toBe(f.requestId);
    expect(released.coordination_state?.repayment_retired_request_ids).toContain(f.requestId);
    expect(refund.request_id).toBe(f.requestId);
    const payments = await f.payments();
    const effects = await f.effects();

    // The worker saved the acknowledgment and stopped before completing its command.
    await f.commandQuery().update({ status: 'pending', next_attempt_at: host.clock.now() });
    expect(await f.engine.dispatchOutbox(f.tenant, f.connectionId, { operations: ['refund.create'] }))
      .toMatchObject({ succeeded: 1, deferred: 0 });
    await f.engine.repairFromSnapshot(f.tenant, f.connectionId);
    expect(await f.deliver(refund)).toEqual({ status: 'applied' });
    expect(await f.payments()).toEqual(payments);
    expect(await f.effects()).toEqual(effects);
    expect(await refundIdentityReviews(f)()).toEqual([]);
    expect((await repaymentHold(f)).coordination_state?.repayment_hold_adjustment_id).toBeFalsy();
    expect(refundRequests).toHaveLength(2);

    expect(await externalReviews(f)).toEqual([]);

    // A refund made outside Alga on the retired request's payment passes the identity checks and is
    // recorded at once, with its outside-refund review and hold.
    const outsideRefund = await f.providerRefund({ refundAmount: 5000, idempotencyKey: 'outside_after_release' });
    await f.engine.repairFromSnapshot(f.tenant, f.connectionId);
    await f.engine.repairFromSnapshot(f.tenant, f.connectionId);
    expect(await paymentAmounts(f)).toEqual([-7500, -5000, 50000]);
    expect(await refundIdentityReviews(f)()).toEqual([]);
    expect((await externalReviews(f)).map(row => [row.transaction_id, row.status]))
      .toEqual([[outsideRefund.transaction_id, 'open']]);
    expect(await hasAlgaPayExternalRefundHold(db, f.tenant, f.invoiceId)).toBe(true);
  }, 60_000);

  it.each([['snapshot', true], ['event', true], ['snapshot', false], ['event', false]] as const)(
    'T019 outside refund held by a %s releases on a settlement with a repayment refund, flag %s', async (source, enabled) => {
      const fixture = await outsideRefundFixture(true, 7000, 'routed', 'repayment');
      const { f, own, outside, repair, deliverOutside, acknowledge } = fixture;
      f.flag.collectionEnabled = enabled;
      if (source === 'event') await deliverOutside();
      else await repair([own, outside]);
      expect(await paymentAmounts(f)).toEqual([50000]);
      expect(await refundIdentityReviews(f)().where({ status: 'open' })).not.toEqual([]);
      await acknowledge();
      await repair([own, outside]);
      await repair([outside, own]);
      expect(await paymentAmounts(f)).toEqual([-10000, -7000, 50000]);
      expect(await f.effects()).toMatchObject([{ effect_kind: 'cash_reversal', amount_minor: '10000' }]);
      expect(await refundIdentityReviews(f)().where({ status: 'open' })).toEqual([]);
      // Only Alga's own repayment refund reopens a repayment hold.
      expect((await repaymentHold(f)).coordination_state).toMatchObject({
        repayment_hold_adjustment_id: f.adjustment.adjustment_id, repayment_outstanding_minor: 10000,
      });
      await expectBalances(f, 33000, 0, 0, 17000);
      expect(refundRequests).toEqual(Array(3).fill(refundRequests[0]));
      if (enabled) {
        expect((await externalReviews(f)).map(row => [row.transaction_id, row.status]))
          .toEqual([[outside.transaction_id, 'open']]);
        expect(await hasAlgaPayExternalRefundHold(db, f.tenant, f.invoiceId)).toBe(true);
        expect(await gatesWhenReopened(f)).toEqual(HELD);
      } else {
        expect(await externalReviews(f)).toEqual([]);
        expect(await hasAlgaPayExternalRefundHold(db, f.tenant, f.invoiceId)).toBe(false);
      }
    }, 40_000);

  type CollectionTarget = Pick<Awaited<ReturnType<typeof settledInvoice>>,
    'tenant' | 'connectionId' | 'invoiceId' | 'clientId' | 'requestId' | 'delegationId'>;

  /** Ask every place that could request or take money. */
  async function gates(f: CollectionTarget) {
    const link = await lookupAlgaPayInvoiceHostedLink(f.tenant, f.invoiceId, db, { now: host.clock.now() });
    const email = await getAlgaPayInvoiceEmailCollection(db, f.tenant, f.invoiceId, 'reminder');
    const portal = (await getAlgaPayPortalInvoiceContexts({
      knex: db, tenant: f.tenant, clientId: f.clientId, invoiceIds: [f.invoiceId], permittedProfileIds: null,
    }))[f.invoiceId];
    // A direct pin must not route around the hold.
    const pinned = await resolveInvoiceCollectionOwner({
      tenantId: f.tenant, invoiceId: f.invoiceId, purpose: 'autopay', knex: db,
      deps: { hasOutstandingDirect: async () => true, hasDirectMandate: async () => true },
    });
    const delegated = await verifyDirectDelegatedCollection(db, f.tenant, f.invoiceId);
    const confirmation = await syncStore.connectionTransaction(f.tenant, f.connectionId, async tx => {
      const liveInvoice = (await tx.getLiveInvoiceState(f.tenant, f.invoiceId))!;
      const delegation = (await tx.findDelegationById(f.tenant, f.delegationId))!;
      return evaluateAlgaPayConfirmationPreconditions({
        now: host.clock.now(),
        request: {
          request_id: f.requestId, revision: delegation.revision, amount: liveInvoice.balance_due,
          currency: 'USD', deadline: new Date(host.clock.now().getTime() + 3_600_000).toISOString(),
        },
        connection: await tx.findById(f.tenant, f.connectionId),
        delegation,
        liveInvoice,
        ownerResolution: await tx.resolveExclusiveCollectionOwner(f.tenant, f.invoiceId),
        activeReservations: [],
        openCommands: [],
      });
    });
    return {
      link: link.status === 'unavailable' ? link.reason : link.status,
      email: email.reason,
      portalCanPay: portal.canPay,
      portalPending: portal.delegated ? portal.hostedUrlPending : false,
      pinnedOwner: pinned.owner,
      directBalance: delegated,
      confirmation: confirmation.decision === 'defer' ? confirmation.reason : 'approve',
    };
  }

  const HELD = {
    link: 'reconciliation_required', email: 'reconciliation_required', portalCanPay: false, portalPending: false,
    pinnedOwner: 'algapay', directBalance: null, confirmation: 'pending_local_changes',
  };

  /**
   * A request that is otherwise fully collectible for the restored amount, as
   * AlgaPay reports after reopening it. The review hold is then the only block.
   */
  async function reopened(f: CollectionTarget, due: number) {
    await db('algapay_command_outbox')
      .where({ tenant: f.tenant, connection_id: f.connectionId, status: 'pending' })
      .update({ status: 'cancelled' });
    await db('algapay_invoice_delegations').where({ tenant: f.tenant, delegation_id: f.delegationId }).update({
      state: 'partially_paid', effective_amount_minor: due, pending_amount_minor: null,
      coordination_state: {}, hosted_url: 'https://pay.algapay.test/reopened',
    });
  }

  /** Run the real collection gates on an otherwise collectible request, then put the request back. */
  async function gatesWhenReopened(f: CollectionTarget) {
    const delegation = () => db('algapay_invoice_delegations').where({ tenant: f.tenant, delegation_id: f.delegationId });
    const saved = await delegation().first();
    const pending = await db('algapay_command_outbox')
      .where({ tenant: f.tenant, connection_id: f.connectionId, status: 'pending' }).pluck('command_id');
    const invoice = await syncStore.connectionTransaction(f.tenant, f.connectionId,
      async tx => (await tx.getLiveInvoiceState(f.tenant, f.invoiceId))!);
    await reopened(f, invoice.balance_due);
    const result = await gates({ ...f, requestId: saved.remote_request_id });
    await delegation().update({
      state: saved.state, effective_amount_minor: saved.effective_amount_minor,
      pending_amount_minor: saved.pending_amount_minor, coordination_state: saved.coordination_state,
      hosted_url: saved.hosted_url,
    });
    await db('algapay_command_outbox').where({ tenant: f.tenant }).whereIn('command_id', pending)
      .update({ status: 'pending' });
    return result;
  }

  const externalReviews = (f: Pick<CollectionTarget, 'tenant' | 'connectionId'>) =>
    db('algapay_reconciliation_discrepancies').where({ tenant: f.tenant, connection_id: f.connectionId })
      .whereRaw("starts_with(dedupe_key, 'external_refund:')").orderBy('transaction_id');

  /** Exactly these outside refunds are under review, and the invoice is held exactly while any is open. */
  async function expectExternalHold(f: CollectionTarget, open: string[], resolved: string[] = []) {
    const rows = await externalReviews(f);
    expect(rows.map(row => [row.transaction_id, row.status]).sort())
      .toEqual([...open.map(id => [id, 'open']), ...resolved.map(id => [id, 'resolved'])].sort());
    expect(await hasAlgaPayExternalRefundHold(db, f.tenant, f.invoiceId)).toBe(open.length > 0);
    const actual = await gatesWhenReopened(f);
    if (open.length) expect(actual).toEqual(HELD);
    else {
      // A fully settled invoice has nothing to collect, held or not.
      expect(actual.link).not.toBe(HELD.link);
      expect(actual.email).not.toBe(HELD.email);
      expect(actual.confirmation).not.toBe(HELD.confirmation);
    }
  }

  async function resolveExternalReview(f: CollectionTarget & { actor: string }, transactionId: string) {
    staff.allowAll = true;
    staff.user = { user_id: f.actor, user_type: 'internal', tenant: f.tenant, roles: [] };
    admission.tenant = f.tenant;
    const row = await externalReviews(f).where({ transaction_id: transactionId }).first();
    expect(await resolveAlgaPayReviewDiscrepancyAction({
      discrepancyId: row.discrepancy_id, resolutionNote: 'Client still owes this amount.',
    })).toMatchObject({ discrepancy: { status: 'resolved' } });
  }

  describe('T020 refunds made outside Alga', () => {
    type Settled = Awaited<ReturnType<typeof settledInvoice>>;
    let sequence = 20_000;

    async function scenario(paid = 50000) {
      const f = await settledInvoice(paid);
      admission.tenant = f.tenant;
      staff.allowAll = true;
      staff.user = { user_id: f.actor, user_type: 'internal', tenant: f.tenant, roles: [] };
      registerAlgaPayDelegationMutationHandlers(f.registry);
      staff.engine = f.engine;
      return f;
    }

    const providerClient = (f: Settled) => makeClientFactory()(f.accessToken, { writerGeneration: 1 });

    /** A refund issued in the processor, with no Alga command behind it. */
    async function dashboardRefund(f: Settled, amount: number, reason = 'Issued in the processor dashboard') {
      return providerClient(f).createRefund(
        { payment_id: f.payment.payment_id, amount, currency: 'USD', reason },
        { idempotencyKey: randomUUID() },
      );
    }

    async function send(
      f: Settled, type: string, payload: Record<string, unknown>, collectionEnabled: boolean | undefined = true,
    ) {
      const event = {
        event_id: randomUUID(), sequence: ++sequence, schema_version: ALGAPAY_SCHEMA_VERSION, revision: 1,
        occurred_at: host.clock.now().toISOString(), type, request_id: f.requestId,
        external_reference: f.invoiceId, payload,
      } as unknown as AlgaPayEventEnvelope;
      const callbacks: Array<() => Promise<void>> = [];
      const outcome = await syncStore.connectionTransaction(f.tenant, f.connectionId, async tx => {
        await tx.insertEventInbox(f.tenant, {
          connection_id: f.connectionId, event_id: event.event_id, sequence: event.sequence,
          schema_version: 1, event_type: event.type, external_reference: event.external_reference,
          request_id: event.request_id, request_revision: 1, occurred_at: new Date(event.occurred_at),
          payload, status: 'received', applied_at: null,
        });
        const result = await f.registry.resolveEventHandler(event.type)!({
          tenant: f.tenant, connectionId: f.connectionId, event, tx, clock: () => host.clock.now(),
          collectionEnabled, onAfterCommit: callback => { callbacks.push(callback); },
        });
        if (result?.status === 'applied') {
          await tx.updateEventInboxStatus(f.tenant, f.connectionId, event.event_id, 'applied', host.clock.now());
        }
        return result;
      });
      for (const callback of callbacks) await callback();
      return outcome;
    }

    function sendRefund(
      f: Settled, refund: Refund, options: { status?: 'succeeded' | 'failed'; collectionEnabled?: boolean } = {},
    ) {
      const status = options.status ?? 'succeeded';
      return send(f, `refund.${status}`, {
        refund_id: refund.refund_id, transaction_id: refund.transaction_id, allocation_id: refund.allocation_id,
        original_transaction_id: refund.original_transaction_id, payment_id: refund.payment_id,
        amount: refund.amount, currency: refund.currency, reason: refund.reason, status,
      }, options.collectionEnabled ?? true);
    }

    function sendReturn(f: Settled, amount: number, collectionEnabled = true, currency = 'USD') {
      return send(f, 'payment.returned', {
        payment_id: f.payment.payment_id, transaction_id: `txn_return_${randomUUID()}`,
        allocation_id: `alloc_return_${randomUUID()}`, original_transaction_id: f.payment.transaction_id,
        attempt_id: null, method: 'ach_debit', amount, net_amount: amount, currency, fee_amount: 0,
        return_code: 'R01', return_reason: 'Insufficient funds',
      }, collectionEnabled);
    }

    const amounts = async (f: Settled) =>
      (await db('invoice_payments').where({ tenant: f.tenant, invoice_id: f.invoiceId }))
        .map(row => Number(row.amount)).sort((a, b) => a - b);
    const reviews = (f: Settled) => db('algapay_reconciliation_discrepancies')
      .where({ tenant: f.tenant, connection_id: f.connectionId }).orderBy('created_at');
    const holds = async (f: Settled) =>
      (await reviews(f)).filter(row => row.dedupe_key.startsWith('external_refund:') && row.status === 'open')
        .map(row => row.transaction_id).sort();
    const delegationRow = (f: Settled) => db('algapay_invoice_delegations')
      .where({ tenant: f.tenant, delegation_id: f.delegationId }).first();

    /** Let AlgaPay's own view of the request catch up with the refund. */
    async function syncRemote(f: Settled) {
      host.clock.advance(120_000);
      await db('algapay_command_outbox')
        .where({ tenant: f.tenant, connection_id: f.connectionId, status: 'pending' })
        .update({ next_attempt_at: host.clock.now() });
      await f.engine.dispatchOutbox(f.tenant, f.connectionId);
      await f.engine.repairFromSnapshot(f.tenant, f.connectionId);
    }

    async function resolve(f: Settled, transactionId: string) {
      const row = await db('algapay_reconciliation_discrepancies')
        .where({ tenant: f.tenant, dedupe_key: `external_refund:${transactionId}` }).first();
      const result = await resolveAlgaPayReviewDiscrepancyAction({
        discrepancyId: row.discrepancy_id, resolutionNote: 'Client still owes this amount.',
      });
      expect(result).toMatchObject({ discrepancy: { status: 'resolved' } });
    }

    const capacity = (f: Settled) => db.transaction(trx => readAlgaPayLegacyRefundCapacity(trx, f.tenant, {
      invoiceId: f.invoiceId, connectionId: f.connectionId,
      paymentId: f.source.payment_id, allocationId: f.payment.allocation_id,
    }));

    it('posts one reversal, holds every collection path across event, snapshot and replay, then releases', async () => {
      const f = await scenario();
      const creditsBefore = await db('credit_tracking').where({ tenant: f.tenant });
      const refund = await dashboardRefund(f, 10000);

      await expect(sendRefund(f, refund)).resolves.toEqual({ status: 'applied' });
      await f.engine.repairFromSnapshot(f.tenant, f.connectionId);
      await sendRefund(f, refund);
      // A fresh engine stands in for a restart.
      const restarted = makeMoneyEngine({ isCollectionEnabled: async () => true });
      await restarted.repairFromSnapshot(f.tenant, f.connectionId);

      expect(await amounts(f)).toEqual([-10000, 50000]);
      const [review, ...others] = await reviews(f);
      expect(others).toEqual([]);
      expect(review).toMatchObject({
        status: 'open', conflict_kind: 'other', invoice_id: f.invoiceId, transaction_id: refund.transaction_id,
        dedupe_key: `external_refund:${refund.transaction_id}`,
      });
      expect(review.detail).toContain('collection on this invoice is on hold');
      expect(review.detail).toContain('100.00 USD');
      expect(review.detail).not.toContain('minor units');
      // No price reduction, credit note, grant or adjustment effect.
      expect(Number((await db('invoices').where({ tenant: f.tenant, invoice_id: f.invoiceId }).first()).credit_applied)).toBe(0);
      expect(await db('invoices').where({ tenant: f.tenant, invoice_type: 'credit_note' })).toEqual([]);
      expect(await db('credit_tracking').where({ tenant: f.tenant })).toEqual(creditsBefore);
      expect(await db('algapay_adjustment_effects').where({ tenant: f.tenant })).toEqual([]);

      // The hold outlives AlgaPay's status read and a snapshot repair.
      await syncRemote(f);
      expect(await holds(f)).toEqual([refund.transaction_id]);
      expect((await gates(f)).link).toBe('reconciliation_required');
      await expect(capacity(f)).rejects.toThrow();

      // Neither a queued amend nor staff acknowledgment reaches AlgaPay while held.
      await reopened(f, 10000);
      const remoteBefore = await providerClient(f).getPaymentRequest(f.requestId);
      const { command } = await syncStore.connectionTransaction(f.tenant, f.connectionId, tx => tx.insertCommand(f.tenant, {
        connectionId: f.connectionId, delegationId: f.delegationId, operation: 'payment_request.amend',
        idempotencyKey: `amend_${randomUUID()}`,
        payload: {
          version: 1, invoice_id: f.invoiceId, if_match_revision: remoteBefore.revision, amount: 10000,
          expected_amount_paid: 40000, reason: 'balance_adjustment',
        },
      }));
      await db('algapay_invoice_delegations').where({ tenant: f.tenant, delegation_id: f.delegationId })
        .update({ pending_amount_minor: 10000 });
      await f.engine.dispatchOutbox(f.tenant, f.connectionId);
      expect(await db('algapay_command_outbox').where({ tenant: f.tenant, command_id: command.command_id }).first())
        .toMatchObject({ status: 'pending', last_error_code: 'external_refund_held' });
      expect(await providerClient(f).getPaymentRequest(f.requestId)).toEqual(remoteBefore);
      await expect(acknowledgeAlgaPayDelegationReconciliationAction({
        invoiceId: f.invoiceId, resolutionNote: 'Try to clear the hold.',
      })).resolves.toMatchObject({ messageKey: expect.stringContaining('externalRefundReviewRequired') });

      // Nor is collection authority renewed for it.
      await reopened(f, 10000);
      const renewal = await syncStore.connectionTransaction(f.tenant, f.connectionId, tx => tx.insertCommand(f.tenant, {
        connectionId: f.connectionId, delegationId: f.delegationId, operation: 'payment_request.renew',
        idempotencyKey: `renew_${randomUUID()}`,
        payload: { version: 1, invoice_id: f.invoiceId, if_match_revision: remoteBefore.revision },
      }));
      await f.engine.dispatchOutbox(f.tenant, f.connectionId);
      expect(await db('algapay_command_outbox')
        .where({ tenant: f.tenant, command_id: renewal.command.command_id }).first())
        .toMatchObject({ status: 'pending', last_error_code: 'external_refund_held' });
      expect(await providerClient(f).getPaymentRequest(f.requestId)).toEqual(remoteBefore);

      // Every gate is closed by the hold alone.
      await reopened(f, 10000);
      expect(await gates(f)).toEqual(HELD);
      // Neither the unpublished-request shortcut nor a settled state bypasses it.
      const row = await delegationRow(f);
      await db('algapay_invoice_delegations').where({ tenant: f.tenant, delegation_id: f.delegationId })
        .update({ state: 'pending', remote_request_id: null });
      expect(await gates(f)).toMatchObject({ link: 'reconciliation_required', portalPending: false });
      await db('algapay_invoice_delegations').where({ tenant: f.tenant, delegation_id: f.delegationId })
        .update({ state: 'paid', remote_request_id: row.remote_request_id });
      expect((await gates(f)).link).toBe('reconciliation_required');
      await reopened(f, 10000);

      await resolve(f, refund.transaction_id);
      await sendRefund(f, refund);
      await f.engine.repairFromSnapshot(f.tenant, f.connectionId);
      expect(await holds(f)).toEqual([]);
      expect(await reviews(f)).toHaveLength(1);
      expect(await amounts(f)).toEqual([-10000, 50000]);

      await reopened(f, 10000);
      expect(await gates(f)).toEqual({
        link: 'ready', email: null, portalCanPay: true, portalPending: false,
        pinnedOwner: 'direct', directBalance: 10000, confirmation: 'approve',
      });
      await expect(capacity(f)).resolves.toMatchObject({ remaining: 40000 });
    });

    it('rolls the reversal and identities back when the review item cannot be written', async () => {
      const f = await scenario();
      const refund = await dashboardRefund(f, 10000);
      await db.raw(`CREATE FUNCTION reject_external_review() RETURNS trigger LANGUAGE plpgsql AS
        $$ BEGIN RAISE EXCEPTION 'injected review failure'; END $$`);
      await db.raw(`CREATE TRIGGER reject_external_review BEFORE INSERT ON algapay_reconciliation_discrepancies
        FOR EACH ROW EXECUTE FUNCTION reject_external_review()`);
      try {
        await expect(sendRefund(f, refund)).rejects.toThrow('injected review failure');
        expect(await amounts(f)).toEqual([50000]);
        expect(await db('algapay_transaction_identities')
          .where({ tenant: f.tenant, transaction_id: refund.transaction_id })).toEqual([]);
        expect(await db('algapay_allocation_identities')
          .where({ tenant: f.tenant, allocation_id: refund.allocation_id })).toEqual([]);
      } finally {
        await db.raw('DROP TRIGGER reject_external_review ON algapay_reconciliation_discrepancies');
        await db.raw('DROP FUNCTION reject_external_review()');
      }
      await sendRefund(f, refund);
      expect(await amounts(f)).toEqual([-10000, 50000]);
      expect(await holds(f)).toEqual([refund.transaction_id]);
    });

    it('holds until every unmatched refund on the invoice is resolved', async () => {
      const f = await scenario();
      const first = await dashboardRefund(f, 10000);
      const second = await dashboardRefund(f, 5000);
      await f.engine.pollEvents(f.tenant, f.connectionId);
      await f.engine.repairFromSnapshot(f.tenant, f.connectionId);
      expect(await holds(f)).toEqual([first.transaction_id, second.transaction_id].sort());
      expect(await amounts(f)).toEqual([-10000, -5000, 50000]);

      await reopened(f, 15000);
      await resolve(f, first.transaction_id);
      expect(await gates(f)).toEqual(HELD);

      await resolve(f, second.transaction_id);
      await f.engine.repairFromSnapshot(f.tenant, f.connectionId);
      expect(await holds(f)).toEqual([]);
      await reopened(f, 15000);
      expect(await gates(f)).toMatchObject({ link: 'ready', directBalance: 15000, confirmation: 'approve' });
    });

    it('records neither a reversal nor a hold for a failed unmatched refund', async () => {
      const f = await scenario();
      const refund = await dashboardRefund(f, 10000);
      await expect(sendRefund(f, refund, { status: 'failed' })).resolves.toEqual({ status: 'applied' });
      expect(await amounts(f)).toEqual([50000]);
      expect(await reviews(f)).toEqual([]);
    });

    it('adds no review or hold with the flag off, and keeps an accepted hold when the flag turns off', async () => {
      const off = await scenario();
      const refund = await dashboardRefund(off, 10000);
      await sendRefund(off, refund, { collectionEnabled: false });
      await sendReturn(off, 50000, false);
      expect(await amounts(off)).toEqual([-50000, -10000, 50000]);
      // Only the pre-existing cumulative over-reversal check still applies.
      const [mismatch, ...others] = await reviews(off);
      expect(others).toEqual([]);
      expect(mismatch.conflict_kind).toBe('reversal_mismatch');
      expect(Number(mismatch.expected_amount_minor)).toBe(50000);
      expect(Number(mismatch.actual_amount_minor)).toBe(60000);
      expect(mismatch.detail).toMatch(
        /^Cumulative reversals \(600\.00 USD\) for original transaction \S+ exceeded original payment \(500\.00 USD\)\.$/,
      );
      expect(await holds(off)).toEqual([]);

      const f = await scenario();
      const held = await dashboardRefund(f, 10000);
      await sendRefund(f, held);
      admission.enabled = false;
      expect(await gates(f)).toEqual(HELD);
      const row = await db('algapay_reconciliation_discrepancies').where({ tenant: f.tenant }).first();
      await expect(resolveAlgaPayReviewDiscrepancyAction({ discrepancyId: row.discrepancy_id, resolutionNote: 'x' }))
        .resolves.not.toHaveProperty('discrepancy');
      expect(await holds(f)).toEqual([held.transaction_id]);
    });

    it('shows zero-decimal over-reversal amounts without decimals in the review item', async () => {
      const f = await scenario();
      await db('invoices').where({ tenant: f.tenant, invoice_id: f.invoiceId }).update({ currency_code: 'JPY' });
      await db('algapay_transaction_identities')
        .where({ tenant: f.tenant, connection_id: f.connectionId, transaction_id: f.payment.transaction_id })
        .update({ currency_code: 'JPY' });

      await expect(sendReturn(f, 60000, true, 'JPY')).resolves.toEqual({ status: 'applied' });

      const [mismatch] = await reviews(f);
      expect(mismatch.detail).toMatch(
        /^Cumulative reversals \(60000 JPY\) for original transaction \S+ exceeded original payment \(50000 JPY\)\.$/,
      );
    });

    it('keeps failed payments, ACH returns and lost disputes on their correction paths', async () => {
      const returned = await scenario();
      await expect(send(returned, 'payment.failed', {
        payment_id: `pay_${randomUUID()}`, transaction_id: `txn_${randomUUID()}`, allocation_id: `alloc_${randomUUID()}`,
        attempt_id: null, method: 'card', amount: 100, net_amount: 100, fee_amount: 0, currency: 'USD',
        original_transaction_id: null, failure_code: 'declined', failure_message: 'Declined',
      })).resolves.toEqual({ status: 'applied' });
      expect(await amounts(returned)).toEqual([50000]);
      expect(await reviews(returned)).toEqual([]);
      await expect(sendReturn(returned, 50000)).resolves.toEqual({ status: 'applied' });
      expect(await amounts(returned)).toEqual([-50000, 50000]);
      expect(await reviews(returned)).toEqual([]);

      const disputed = await scenario();
      await send(disputed, 'dispute.resolved', {
        dispute_id: `dp_${randomUUID()}`, payment_id: disputed.payment.payment_id,
        transaction_id: `txn_${randomUUID()}`, allocation_id: `alloc_${randomUUID()}`,
        original_transaction_id: disputed.payment.transaction_id, amount: 50000, currency: 'USD',
        reason: 'fraudulent', status: 'lost',
      });
      expect(await amounts(disputed)).toEqual([-50000, 50000]);
      expect(await holds(disputed)).toEqual([]);
      expect((await delegationRow(disputed)).coordination_state.reconciliation_required).toBe(true);
    });

    async function legacyCommand(f: Settled, amount: number) {
      const payload = {
        version: 1, invoice_id: f.invoiceId, payment_id: f.payment.payment_id,
        original_transaction_id: f.payment.transaction_id, amount, currency: 'USD',
        reason: 'Legacy staff refund', initiator_reference: 'actor_legacy',
      };
      const key = `ap_refund_${randomUUID().replaceAll('-', '')}`;
      const { command } = await syncStore.connectionTransaction(f.tenant, f.connectionId, tx => tx.insertCommand(f.tenant, {
        connectionId: f.connectionId, delegationId: f.delegationId, operation: 'refund.create',
        idempotencyKey: key, payload,
      }));
      const row = () => db('algapay_command_outbox').where({ tenant: f.tenant, command_id: command.command_id });
      return {
        row,
        /** The provider accepts the command while its acknowledgment is still unknown. */
        remoteRefund: () => providerClient(f).createRefund({
          payment_id: payload.payment_id, amount, currency: 'USD', reason: payload.reason,
          initiator_reference: payload.initiator_reference,
        }, { idempotencyKey: key }),
        sent: () => row().update({ status: 'pending', attempt_count: 1, next_attempt_at: host.clock.now() }),
        async dispatch() {
          await row().update({ next_attempt_at: host.clock.now() });
          return f.engine.dispatchOutbox(f.tenant, f.connectionId);
        },
      };
    }

    it.each(['acknowledgment first', 'event first'] as const)('never holds a legacy refund: %s', async order => {
      const f = await scenario();
      const command = await legacyCommand(f, 10000);
      await command.sent();
      const refund = await command.remoteRefund();
      if (order === 'acknowledgment first') await command.dispatch();
      await sendRefund(f, refund);
      expect(await holds(f)).toEqual([]);
      if (order === 'event first') await command.dispatch();
      await f.engine.repairFromSnapshot(f.tenant, f.connectionId);

      expect((await command.row().first()).status).toBe('succeeded');
      expect(await amounts(f)).toEqual([-10000, 50000]);
      expect(await reviews(f)).toEqual([]);
    });

    it('holds a lookalike external refund once the command acknowledges a different one', async () => {
      const f = await scenario();
      const command = await legacyCommand(f, 10000);
      await command.sent();
      const external = await dashboardRefund(f, 10000);
      await sendRefund(f, external);
      // Provisionally the command's own: identical source and amount, not yet acknowledged.
      expect(await holds(f)).toEqual([]);

      await command.dispatch();
      expect(await holds(f)).toEqual([external.transaction_id]);
      await f.engine.repairFromSnapshot(f.tenant, f.connectionId);
      expect(await holds(f)).toEqual([external.transaction_id]);
      expect(await amounts(f)).toEqual([-10000, -10000, 50000]);
      expect(await gates(f)).toEqual(HELD);
    });

    it('moves the hold to the external refund when the legacy one arrives second', async () => {
      const f = await scenario();
      const command = await legacyCommand(f, 10000);
      await command.sent();
      const external = await dashboardRefund(f, 10000);
      await sendRefund(f, external);
      const own = await command.remoteRefund();
      await sendRefund(f, own);
      // One command explains one refund, so the second is held until the acknowledgment.
      expect(await holds(f)).toEqual([own.transaction_id]);

      await command.dispatch();
      expect(await holds(f)).toEqual([external.transaction_id]);
    });

    it('holds the claimed refund when AlgaPay rejects the legacy command', async () => {
      const f = await scenario();
      const command = await legacyCommand(f, 50000);
      await command.sent();
      const external = await dashboardRefund(f, 50000);
      await sendRefund(f, external);
      expect(await holds(f)).toEqual([]);

      await command.dispatch();
      expect((await command.row().first()).status).toBe('failed');
      expect(await holds(f)).toEqual([external.transaction_id]);
    });

    /** A dispatched, unacknowledged command that has provisionally claimed a dashboard refund. */
    async function claimedByLegacyCommand(f: Settled) {
      const command = await legacyCommand(f, 10000);
      await command.sent();
      const external = await dashboardRefund(f, 10000);
      await sendRefund(f, external);
      expect(await holds(f)).toEqual([]);
      return { command, external };
    }
    const failRefundCall = (status: number, code: string) => control('algapay/faults/operation-fault/arm', {
      operation: 'POST /refunds', status, code, remaining: 1,
    });

    it('shows a zero-decimal refund amount without decimals in the review item', async () => {
      const f = await scenario();
      const { command, external } = await claimedByLegacyCommand(f);
      // The claim review takes its currency from the stored identity.
      await db('algapay_transaction_identities')
        .where({ tenant: f.tenant, connection_id: f.connectionId, transaction_id: external.transaction_id })
        .update({ currency_code: 'JPY' });

      await failRefundCall(404, 'not_found');
      await command.dispatch();

      const [review] = await reviews(f);
      expect(review.detail).toContain('Refund made outside Alga: 10000 JPY was returned');
    });

    it.each([
      { status: 404, code: 'not_found' },
      { status: 403, code: 'missing_grant' },
    ])('holds the claimed refund when the retry is parked by $code, and releases it if later acknowledged as its own', async ({ status, code }) => {
      const f = await scenario();
      const { command, external } = await claimedByLegacyCommand(f);

      await failRefundCall(status, code);
      await command.dispatch();

      expect(await command.row().first()).toMatchObject({ status: 'failed', last_error_code: code });
      expect(await holds(f)).toEqual([external.transaction_id]);
      await reopened(f, 10000);
      expect(await gates(f)).toEqual(HELD);

      // The provider had accepted this command's key, so a manual retry names its own refund.
      const own = await command.remoteRefund();
      await sendRefund(f, own);
      expect(await holds(f)).toEqual([external.transaction_id, own.transaction_id].sort());
      await command.row().update({ status: 'pending' });
      await command.dispatch();

      expect((await command.row().first()).status).toBe('succeeded');
      expect(await holds(f)).toEqual([external.transaction_id]);
    });

    it('releases a held claim when a failed command is retried and acknowledges that refund', async () => {
      const f = await scenario();
      const command = await legacyCommand(f, 10000);
      await command.sent();
      const own = await command.remoteRefund();
      await sendRefund(f, own);
      await failRefundCall(404, 'not_found');
      await command.dispatch();
      expect(await holds(f)).toEqual([own.transaction_id]);

      await command.row().update({ status: 'pending' });
      await command.dispatch();

      expect((await command.row().first()).status).toBe('succeeded');
      expect(await holds(f)).toEqual([]);
    });

    it('holds the claimed refund when the publish gate parks the command before it is sent', async () => {
      const f = await scenario();
      const { command, external } = await claimedByLegacyCommand(f);
      const connection = () => db('algapay_connections').where({ tenant: f.tenant, connection_id: f.connectionId });
      const { capabilities } = await connection().first();
      await connection().update({
        capabilities: { ...capabilities, enabled: { ...capabilities.enabled, refunds: false } },
      });

      // The status change and the hold commit together.
      await db.raw(`CREATE FUNCTION reject_claim_review() RETURNS trigger LANGUAGE plpgsql AS
        $$ BEGIN RAISE EXCEPTION 'injected review failure'; END $$`);
      await db.raw(`CREATE TRIGGER reject_claim_review BEFORE INSERT ON algapay_reconciliation_discrepancies
        FOR EACH ROW EXECUTE FUNCTION reject_claim_review()`);
      try {
        await command.dispatch().catch(() => undefined);
        expect((await command.row().first()).status).not.toBe('failed');
        expect(await holds(f)).toEqual([]);
      } finally {
        await db.raw('DROP TRIGGER reject_claim_review ON algapay_reconciliation_discrepancies');
        await db.raw('DROP FUNCTION reject_claim_review()');
      }

      await command.row().update({ status: 'pending' });
      await command.dispatch();

      expect(await command.row().first()).toMatchObject({ status: 'failed', last_error_code: 'capability_disabled' });
      expect(await holds(f)).toEqual([external.transaction_id]);
    });

    it('waits through a transient failure and never holds the refund the command then acknowledges', async () => {
      const f = await scenario();
      const command = await legacyCommand(f, 10000);
      await command.sent();
      const own = await command.remoteRefund();
      await sendRefund(f, own);
      await failRefundCall(503, 'service_unavailable');
      await command.dispatch();

      expect(await command.row().first()).toMatchObject({ status: 'pending', attempt_count: 2 });
      expect(await reviews(f)).toEqual([]);

      await command.dispatch();

      expect((await command.row().first()).status).toBe('succeeded');
      expect(await reviews(f)).toEqual([]);
    });

    it.each(['never sent', 'sent with a lost response'] as const)(
      'holds an external refund that was deferred behind an adjustment command once a snapshot rules it out (%s)',
      async command => {
        const a = await adjustmentFixture(50000, 10000, 'refund');
        const sent = command === 'sent with a lost response';
        let external: Refund;
        if (sent) {
          await control('algapay/faults/lost-response/arm', { operation: 'POST /refunds', mode: 'destroy' });
          expect(await a.engine.dispatchOutbox(a.tenant, a.connectionId)).toMatchObject({ retried: 1 });
          external = await a.providerRefund({ idempotencyKey: randomUUID() });
          await expect(a.deliver(external)).resolves.toEqual({ status: 'ignored' });
          await a.commandQuery().update({ next_attempt_at: host.clock.now() });
          expect(await a.engine.dispatchOutbox(a.tenant, a.connectionId)).toMatchObject({ succeeded: 1 });
        } else {
          await a.commandQuery().update({ status: 'in_flight' });
          external = await a.providerRefund({ idempotencyKey: randomUUID() });
          await expect(a.deliver(external)).resolves.toEqual({ status: 'ignored' });
          await a.commandQuery().update({ status: 'pending', next_attempt_at: host.clock.now() });
          // The unresolved claim keeps the command unsent, so there is no acknowledgment to replay.
          expect(await a.engine.dispatchOutbox(a.tenant, a.connectionId)).toMatchObject({ succeeded: 0 });
          expect((await a.commandQuery().first()).last_error_code).toBe('refund_reconciliation_required');
        }

        // Neither way does the other transaction post before a complete snapshot.
        const payments = async () => (await a.payments()).map(row => Number(row.amount)).sort((x, y) => x - y);
        expect(await payments()).toEqual([50000]);
        await expectExternalHold(a, []);
        const posts = [...refundRequests];

        const row = (reversalId: string, transactionId: string, allocationId: string) => ({
          ...failedRefundSnapshot(a, external).snapshot.reversals[0], status: 'succeeded', reversal_id: reversalId,
          transaction_id: transactionId, allocation_id: allocationId,
        });
        const rows = [row('external_reversal', external.transaction_id, external.allocation_id)];
        if (sent) {
          const { payload } = await a.commandQuery().first();
          rows.push(row('own_reversal', payload.remote_transaction_id, payload.remote_allocation_id));
        }
        const repair = completeSnapshotRepair(a);
        await repair(rows);
        await repair(rows);

        expect(await payments()).toEqual(sent ? [-10000, -10000, 50000] : [-10000, 50000]);
        await expectExternalHold(a, [external.transaction_id]);
        expect(await db('algapay_reconciliation_discrepancies').where({ tenant: a.tenant, status: 'open' }))
          .toEqual([expect.objectContaining({ dedupe_key: `external_refund:${external.transaction_id}` })]);
        expect((await a.effects()).map(effect => effect.effect_kind).sort())
          .toEqual(sent ? ['cash_reversal', 'consumed_adjustment'] : []);
        expect(refundRequests).toEqual(posts);
      });

    it.each([true, false])('records an ACH return over headroom and leaves issued credit alone (flag %s)', async enabled => {
      const a = await adjustmentFixture(50000, 10000, 'split');
      const creditBefore = await a.credits();
      const [{ transaction_id }] = await db('algapay_allocation_identities')
        .where({ tenant: a.tenant, alga_payment_id: a.source.payment_id }).select('transaction_id');
      await a.commandQuery().update({ status: 'cancelled' });
      const f = {
        ...a, registry: createAlgaPaySyncHandlerRegistry(),
        requestId: (await db('algapay_invoice_delegations')
          .where({ tenant: a.tenant, delegation_id: a.delegationId }).first()).remote_request_id,
        payment: { transaction_id, payment_id: a.source.metadata.algapay_payment_id },
      } as unknown as Settled;
      registerAlgaPayMoneyPostingHandlers(f.registry);

      await expect(sendReturn(f, 50000, enabled)).resolves.toEqual({ status: 'applied' });

      expect(await amounts(f)).toEqual([-50000, 50000]);
      expect(await a.credits()).toEqual(creditBefore);
      const flagged = await reviews(f);
      if (!enabled) {
        expect(flagged).toEqual([]);
        return;
      }
      // 50000 returned + 5000 issued credit + 10000 still reserved for cash.
      expect(flagged).toEqual([expect.objectContaining({ conflict_kind: 'reversal_mismatch', status: 'open' })]);
      expect(Number(flagged[0].expected_amount_minor)).toBe(50000);
      expect(Number(flagged[0].actual_amount_minor)).toBe(65000);
      expect(flagged[0].detail).toMatch(
        /^Reversals, refund credit and outstanding refunds \(650\.00 USD\) for original transaction \S+ exceeded original payment \(500\.00 USD\)\. Issued credit was not changed\.$/,
      );
      await db('algapay_reconciliation_discrepancies').where({ tenant: a.tenant }).update({ status: 'resolved' });
      await expect(db.transaction(trx => readAlgaPayLegacyRefundCapacity(trx, a.tenant, {
        invoiceId: a.invoiceId, connectionId: a.connectionId,
        paymentId: a.source.payment_id, allocationId: a.sourceAllocation.allocation_id,
      }))).rejects.toThrow('exceeds its original invoice allocation');
    });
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
    // Collection checks also read the ACH and credit-recovery columns every migrated database has.
    // The ACH migration adds a constraint, so apply the set once per suite database.
    if (!await db.schema.hasColumn('invoice_autopay_attempts', 'submission_reservation')) {
      for (const name of [
        '20261222150000_track_legacy_checkout_credit_recovery', '20261228031312_stripe_ach_autopay',
        '20261228035400_recover_stripe_ach_work', '20270101044055_mark_unsubmitted_recovered_autopay',
        '20270101044057_reserve_recovered_autopay_submission',
      ]) await migration(`../../../../ee/server/migrations/${name}.cjs`).up(db);
    }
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

  it.each(['before', 'after'] as const)('T020 an outside refund arriving %s a repayment release is queued stops the new payment request', async order => {
    const f = await adjustmentFixture(50000, 10000, 'repayment');
    const { tenant, connectionId, delegationId } = f;
    await f.ack(await f.providerRefund());
    await f.engine.pollEvents(tenant, connectionId);
    const readStatus = async () => {
      await db('algapay_command_outbox').where({ tenant, connection_id: connectionId, status: 'pending' })
        .update({ next_attempt_at: host.clock.now() });
      await f.engine.dispatchOutbox(tenant, connectionId, { operations: ['payment_request.read_status'] });
      return (await syncStore.findDelegationById(tenant, delegationId))!;
    };
    const user: IUserWithRoles = { ...(await db('users').where({ tenant, user_id: f.actor }).first()), roles: [] };
    await grantRepaymentRelease(tenant, user.user_id);
    const release = async () => releaseAlgaPayRepayment(db, user, tenant, {
      adjustmentId: f.adjustment.adjustment_id, expectedRevision: (await readStatus()).revision,
    });
    const created = vi.spyOn(AlgaPayClient.prototype, 'createPaymentRequest');
    try {
      if (order === 'after') expect(await release()).toMatchObject({ status: 'queued' });
      const outside = await f.processor().createRefund(
        { payment_id: f.payment.payment_id, amount: 5000, currency: 'USD', reason: 'Issued in the processor dashboard' },
        { idempotencyKey: randomUUID() },
      );
      await f.engine.pollEvents(tenant, connectionId);
      expect(await db('algapay_reconciliation_discrepancies').where({ tenant, delegation_id: delegationId }))
        .toEqual([expect.objectContaining({ dedupe_key: `external_refund:${outside.transaction_id}`, status: 'open' })]);

      if (order === 'before') {
        expect(await release()).toEqual({ status: 'reconciliation_required' });
      } else {
        await f.engine.dispatchOutbox(tenant, connectionId, { operations: ['payment_request.release_repayment'] });
        expect(await db('algapay_command_outbox').where({ tenant, operation: 'payment_request.release_repayment' }).first())
          .toMatchObject({ status: 'failed', last_error_code: 'repayment_release_reconciliation_required' });
      }
      expect(created).not.toHaveBeenCalled();
      expect(await syncStore.findDelegationById(tenant, delegationId)).toMatchObject({
        remote_request_id: f.requestId, hosted_url: null,
      });
      expect(await lookupAlgaPayInvoiceHostedLink(tenant, f.invoiceId, db))
        .toMatchObject({ status: 'unavailable', reason: 'reconciliation_required' });
    } finally {
      created.mockRestore();
    }
  });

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

    expect(deriveAdjustmentOutcome(
      await f.ledger.legs().findMany({ adjustment_id: f.adjustment.adjustment_id }), await f.effects(), f.adjustment,
    )).toBe('complete');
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

  type Fixture = Awaited<ReturnType<typeof adjustmentFixture>>;

  /** $500 invoice, $300 paid, $200 request still open, $100 repayment refund. */
  const partlyPaidRepayment = () =>
    adjustmentFixture(30000, 10000, 'repayment', false, undefined, undefined, 50000);
  const dispatchOnly = (f: Fixture, operation: string) =>
    f.engine.dispatchOutbox(f.tenant, f.connectionId, { operations: [operation] });
  const dispatchRefund = (f: Fixture) => dispatchOnly(f, 'refund.create');
  const makeDue = (f: Fixture, operation = 'refund.create') => db('algapay_command_outbox')
    .where({ tenant: f.tenant, operation, status: 'pending' }).update({ next_attempt_at: host.clock.now() });
  const redispatchRefund = async (f: Fixture) => { await makeDue(f); return dispatchRefund(f); };
  const heldDelegation = async (f: Fixture) => (await syncStore.findDelegationById(f.tenant, f.delegationId))!;
  const balanceDue = async (f: Fixture) =>
    (await syncStore.getLiveInvoiceState(f.tenant, f.invoiceId))?.balance_due;
  const providerClient = (f: Fixture) => makeClientFactory()(f.accessToken, { writerGeneration: 1 });
  const commandsFor = (f: Fixture, operation: string) => db('algapay_command_outbox')
    .where({ tenant: f.tenant, delegation_id: f.delegationId, operation }).orderBy('created_at');
  const providerRefundsSeen = async (f: Fixture) => db('algapay_event_inbox')
    .where({ tenant: f.tenant, connection_id: f.connectionId, event_type: 'refund.succeeded' });
  const startPayment = (f: Fixture, requestId: string, amount: number) =>
    control<{ attempt: { attempt_id: string } }>('algapay/actions/start-guest-checkout', {
      connectionId: f.remoteConnectionId, requestId, method: 'card', amount,
    });
  const completePayment = (f: Fixture, attemptId: string) =>
    control<{ payment: Payment }>('algapay/actions/complete-collection-attempt', {
      connectionId: f.remoteConnectionId, attemptId,
    });
  const insertCommand = (f: Fixture, operation: string, idempotencyKey: string, payload: Record<string, unknown>) =>
    syncStore.connectionTransaction(f.tenant, f.connectionId, tx => tx.insertCommand(f.tenant, {
      connectionId: f.connectionId, delegationId: f.delegationId, operation, idempotencyKey, payload,
    }));
  const readStatus = async (f: Fixture, key: string) => {
    await insertCommand(f, 'payment_request.read_status', key, { version: 1, invoice_id: f.invoiceId });
    return dispatchOnly(f, 'payment_request.read_status');
  };
  const staffUser = async (f: Fixture): Promise<IUserWithRoles> =>
    ({ ...(await db('users').where({ tenant: f.tenant, user_id: f.actor }).first()), roles: [] });
  const setGrants = async (f: Fixture, change: (grants: string[]) => string[]) => {
    const row = await db('algapay_connections').where({ tenant: f.tenant, connection_id: f.connectionId }).first();
    await db('algapay_connections').where({ tenant: f.tenant, connection_id: f.connectionId })
      .update({ grants: JSON.stringify({ ...row.grants, granted: change(row.grants.granted) }) });
  };

  it.each(['succeeds', 'fails'] as const)('waits for an active payment that %s, then sends the refund', async result => {
    const f = await partlyPaidRepayment();
    const { attempt } = await startPayment(f, f.requestId, 20000);
    const withdrawCalls = vi.spyOn(AlgaPayClient.prototype, 'withdrawPaymentRequest');
    const refundCalls = vi.spyOn(AlgaPayClient.prototype, 'createRefund');
    try {
      expect(await dispatchRefund(f)).toMatchObject({ deferred: 1 });
      expect(await f.commandQuery().first()).toMatchObject({
        status: 'pending', last_error_code: 'repayment_waiting_active_payment',
      });
      expect(await heldDelegation(f)).toMatchObject({
        hosted_url: null,
        coordination_state: {
          repayment_hold_adjustment_id: f.adjustment.adjustment_id,
          repayment_remote_status: { active_attempt_id: attempt.attempt_id },
        },
      });

      // A status read during the wait must not queue its own withdrawal.
      expect(await readStatus(f, 'read-during-wait')).toMatchObject({ succeeded: 1 });
      expect(await commandsFor(f, 'payment_request.withdraw')).toHaveLength(0);
      // Nor may a withdrawal queued for an earlier hold run while the refund owns the close.
      await insertCommand(f, 'payment_request.withdraw', 'queued-hold-withdraw', {
        version: 1, invoice_id: f.invoiceId, if_match_revision: (await heldDelegation(f)).revision,
        requires_zero_balance: false, reason: 'repayment_collection_hold',
      });
      expect(await dispatchOnly(f, 'payment_request.withdraw')).toMatchObject({ deferred: 1 });
      expect((await commandsFor(f, 'payment_request.withdraw'))[0]).toMatchObject({
        status: 'pending', last_error_code: 'repayment_refund_owns_close',
      });
      expect(withdrawCalls).not.toHaveBeenCalled();
      expect(refundCalls).not.toHaveBeenCalled();

      if (result === 'succeeds') await completePayment(f, attempt.attempt_id);
      else await control('algapay/actions/fail-collection-attempt', {
        connectionId: f.remoteConnectionId, requestId: f.requestId, attemptId: attempt.attempt_id,
      });
      await f.engine.pollEvents(f.tenant, f.connectionId);
      expect(await redispatchRefund(f)).toMatchObject({ succeeded: 1 });
      expect(withdrawCalls).toHaveBeenCalledTimes(result === 'succeeds' ? 0 : 1);
      expect(refundCalls).toHaveBeenCalledTimes(1);
      await f.engine.pollEvents(f.tenant, f.connectionId);
      expect(await balanceDue(f)).toBe(result === 'succeeds' ? 10000 : 30000);
      expect((await providerClient(f).getPaymentRequest(f.requestId)).state)
        .toBe(result === 'succeeds' ? 'paid' : 'withdrawn');

      // The deferred withdrawal finishes quietly once the refund no longer owns the close.
      await makeDue(f, 'payment_request.withdraw');
      expect(await dispatchOnly(f, 'payment_request.withdraw')).toMatchObject({ succeeded: 1 });
      expect((await heldDelegation(f)).coordination_state?.reconciliation_required).toBeFalsy();
      expect(withdrawCalls).toHaveBeenCalledTimes(result === 'succeeds' ? 0 : 1);
    } finally {
      withdrawCalls.mockRestore();
      refundCalls.mockRestore();
    }
  }, 30_000);

  it('survives a lost close response, a crash before the refund and a lost refund response', async () => {
    const f = await partlyPaidRepayment();
    const withdrawCalls = vi.spyOn(AlgaPayClient.prototype, 'withdrawPaymentRequest');
    const refundCalls = vi.spyOn(AlgaPayClient.prototype, 'createRefund');
    try {
      await control('algapay/faults/lost-response/arm', {
        operation: 'POST /payment-requests/:id/withdraw', mode: 'destroy',
      });
      expect(await dispatchRefund(f)).toMatchObject({ retried: 1 });
      expect((await providerClient(f).getPaymentRequest(f.requestId)).state).toBe('withdrawn');
      expect(refundCalls).not.toHaveBeenCalled();

      // The worker dies after saving the verified close and before the refund POST.
      refundCalls.mockImplementationOnce(async () => { throw new Error('worker stopped'); });
      expect(await redispatchRefund(f)).toMatchObject({ retried: 1 });
      expect((await heldDelegation(f)).coordination_state?.repayment_remote_status).toMatchObject({
        state: 'withdrawn', amount_remaining: 0,
      });

      await control('algapay/faults/lost-response/arm', { operation: 'POST /refunds', mode: 'destroy' });
      expect(await redispatchRefund(f)).toMatchObject({ retried: 1 });
      expect(await redispatchRefund(f)).toMatchObject({ succeeded: 1 });
      await f.engine.pollEvents(f.tenant, f.connectionId);

      expect(withdrawCalls).toHaveBeenCalledTimes(1);
      expect(await providerRefundsSeen(f)).toHaveLength(1);
      expect(await f.effects()).toHaveLength(1);
      expect(await balanceDue(f)).toBe(30000);
    } finally {
      withdrawCalls.mockRestore();
      refundCalls.mockRestore();
    }
  }, 30_000);

  it('reads again after a revision change between the read and the withdrawal', async () => {
    const f = await partlyPaidRepayment();
    const withdraw = AlgaPayClient.prototype.withdrawPaymentRequest;
    const withdrawCalls = vi.spyOn(AlgaPayClient.prototype, 'withdrawPaymentRequest');
    withdrawCalls.mockImplementationOnce(async function (this: AlgaPayClient, ...args) {
      await providerClient(f).patchPaymentRequest(f.requestId, { due_date: '2027-03-01' }, {
        ifMatch: args[2].ifMatch, idempotencyKey: 'concurrent-change',
      });
      return withdraw.apply(this, args);
    });
    try {
      expect(await dispatchRefund(f)).toMatchObject({ deferred: 1, parked: 0 });
      expect(await f.commandQuery().first()).toMatchObject({
        status: 'pending', last_error_code: 'repayment_closing_request',
      });
      expect(await dispatchRefund(f)).toMatchObject({ succeeded: 1 });
      expect(withdrawCalls).toHaveBeenCalledTimes(2);
    } finally {
      withdrawCalls.mockRestore();
    }
  }, 30_000);

  it('neither closes nor refunds on an identity mismatch, a missing grant or a refusal', async () => {
    const f = await partlyPaidRepayment();
    const readCalls = vi.spyOn(AlgaPayClient.prototype, 'getPaymentRequest');
    const withdrawCalls = vi.spyOn(AlgaPayClient.prototype, 'withdrawPaymentRequest');
    const refundCalls = vi.spyOn(AlgaPayClient.prototype, 'createRefund');
    const expectUntouched = async (code: string) => {
      expect(await redispatchRefund(f)).toMatchObject({ deferred: 1 });
      expect(await f.commandQuery().first()).toMatchObject({ status: 'pending', last_error_code: code });
      expect(refundCalls).not.toHaveBeenCalled();
      expect((await heldDelegation(f)).coordination_state?.repayment_hold_adjustment_id).toBeFalsy();
    };
    try {
      for (const mismatch of [
        { request_id: 'another-request' }, { revision: 0 }, { currency: 'EUR' },
        { external_reference: 'another-invoice' }, { customer_reference: 'another-customer' },
      ]) {
        f.releaseFaults.get = remote => ({ ...remote, ...mismatch });
        await expectUntouched('repayment_request_mismatch');
      }
      f.releaseFaults.get = undefined;
      expect(withdrawCalls).not.toHaveBeenCalled();

      const { grants } = (await syncStore.findById(f.tenant, f.connectionId))!;
      for (const missing of ['payment_requests:read', 'payment_requests:write']) {
        await setGrants(f, () => grants!.granted!.filter(grant => grant !== missing));
        readCalls.mockClear();
        await expectUntouched('repayment_close_not_permitted');
        expect(readCalls).not.toHaveBeenCalled();
      }
      await setGrants(f, () => [...grants!.granted!]);
      expect(withdrawCalls).not.toHaveBeenCalled();

      await control('algapay/faults/operation-fault/arm', {
        operation: 'POST /payment-requests/:id/withdraw', status: 403, code: 'missing_grant',
      });
      expect(await redispatchRefund(f)).toMatchObject({ deferred: 1 });
      expect(await f.commandQuery().first()).toMatchObject({
        status: 'pending', last_error_code: 'repayment_close_not_permitted',
      });
      expect(refundCalls).not.toHaveBeenCalled();
    } finally {
      readCalls.mockRestore();
      withdrawCalls.mockRestore();
      refundCalls.mockRestore();
    }
  }, 60_000);

  it('holds collection before the withdrawal and tolerates the withdrawal event arriving first', async () => {
    const f = await partlyPaidRepayment();
    const withdraw = AlgaPayClient.prototype.withdrawPaymentRequest;
    const withdrawCalls = vi.spyOn(AlgaPayClient.prototype, 'withdrawPaymentRequest');
    let atWithdrawal: Awaited<ReturnType<typeof heldDelegation>> | undefined;
    withdrawCalls.mockImplementationOnce(async function (this: AlgaPayClient, ...args) {
      atWithdrawal = await heldDelegation(f);
      expect(await verifyDirectDelegatedCollection(db, f.tenant, f.invoiceId)).toBeNull();
      expect(await getAlgaPayInvoiceEmailCollection(db, f.tenant, f.invoiceId, 'reminder'))
        .toMatchObject({ reason: 'reconciliation_required' });
      expect(await lookupAlgaPayInvoiceHostedLink(f.tenant, f.invoiceId, db))
        .toMatchObject({ status: 'unavailable' });
      expect(evaluateAlgaPayConfirmationPreconditions({
        now: host.clock.now(), connection: await syncStore.findById(f.tenant, f.connectionId),
        delegation: atWithdrawal,
        request: { request_id: f.requestId, revision: atWithdrawal.revision, amount: 20000, currency: 'USD',
          deadline: new Date(host.clock.now().getTime() + 60000).toISOString() },
        liveInvoice: await syncStore.getLiveInvoiceState(f.tenant, f.invoiceId),
        ownerResolution: { owner: 'algapay', reason: 'delegated' }, activeReservations: [], openCommands: [],
      })).toMatchObject({ reason: 'repayment_collection_held' });
      await insertCommand(f, 'payment_request.amend', 'amend-while-closing', {
        version: 1, invoice_id: f.invoiceId, if_match_revision: atWithdrawal.revision, amount: 20000,
      });
      await insertCommand(f, 'payment_request.renew', 'renew-while-closing', {
        version: 1, invoice_id: f.invoiceId, if_match_revision: atWithdrawal.revision,
      });
      return withdraw.apply(this, args);
    });
    try {
      // Losing the response lets the withdrawal event arrive before the handler saves anything.
      await control('algapay/faults/lost-response/arm', {
        operation: 'POST /payment-requests/:id/withdraw', mode: 'destroy',
      });
      expect(await dispatchRefund(f)).toMatchObject({ retried: 1 });
      expect(atWithdrawal).toMatchObject({
        hosted_url: null,
        coordination_state: { repayment_hold_adjustment_id: f.adjustment.adjustment_id },
      });
      await f.engine.pollEvents(f.tenant, f.connectionId);
      const afterEvent = await heldDelegation(f);
      expect(afterEvent.state).toBe('withdrawn');
      expect(afterEvent.coordination_state?.reconciliation_required).toBeFalsy();
      expect(afterEvent.coordination_state?.blocked_reason).not.toBe('withdrawn_with_local_balance');

      await f.engine.dispatchOutbox(f.tenant, f.connectionId, {
        operations: ['payment_request.amend', 'payment_request.renew'],
      });
      for (const operation of ['payment_request.amend', 'payment_request.renew']) {
        expect((await commandsFor(f, operation))[0]).toMatchObject({ status: 'cancelled' });
      }
      expect(await redispatchRefund(f)).toMatchObject({ succeeded: 1 });
      expect((await heldDelegation(f)).coordination_state?.reconciliation_required).toBeFalsy();
      expect(withdrawCalls).toHaveBeenCalledTimes(1);
    } finally {
      withdrawCalls.mockRestore();
    }
  }, 30_000);

  it('leaves the open request alone for an ordinary partial refund', async () => {
    const f = await adjustmentFixture(30000, 10000, 'refund', false, undefined, undefined, 50000);
    const withdrawCalls = vi.spyOn(AlgaPayClient.prototype, 'withdrawPaymentRequest');
    try {
      expect(await dispatchRefund(f)).toMatchObject({ succeeded: 1 });
      expect(withdrawCalls).not.toHaveBeenCalled();
      expect(await providerClient(f).getPaymentRequest(f.requestId))
        .toMatchObject({ state: 'partially_paid', amount_remaining: 20000 });
      expect((await heldDelegation(f)).coordination_state?.repayment_hold_adjustment_id).toBeFalsy();
    } finally {
      withdrawCalls.mockRestore();
    }
  }, 30_000);

  it('recovers a refund deferred under the old reason code and reports the wait within its scope', async () => {
    const f = await partlyPaidRepayment();
    await f.commandQuery().update({ last_error_code: 'repayment_provider_withdrawal_required' });
    const waits = async (tenant = f.tenant, clientId = f.clientId) =>
      readRepaymentWaits(db, tenant, await heldDelegation(f), clientId);
    expect(await waits()).toEqual([expect.objectContaining({
      adjustmentId: f.adjustment.adjustment_id, amountMinor: 10000,
      reason: 'closing_request', needsAttention: false,
    })]);
    const foreignTenant = await createTenant(db, 'Other waiting tenant');
    expect(await waits(foreignTenant)).toEqual([]);
    expect(await waits(f.tenant, randomUUID())).toEqual([]);
    await f.grantRecovery();
    expect(await readAlgaPayAdjustment(db, f.tenant, f.user, f.adjustment.adjustment_id, true))
      .toMatchObject({ legs: [{ repaymentWait: { reason: 'closing_request', amountMinor: 10000 } }] });

    expect(await dispatchRefund(f)).toMatchObject({ succeeded: 1 });
    expect(await waits()).toEqual([]);
  }, 30_000);

  it('refuses a new repayment that Alga could not close the request for', async () => {
    const f = await partlyPaidRepayment();
    await f.grantRecovery();
    await failCash(f);
    await setGrants(f, grants => grants.filter(grant => grant !== 'payment_requests:write'));
    const quote = (mode: 'repayment' | 'refund') => db.transaction(trx => cashEligibilityError(trx, f.tenant, {
      source: {
        invoiceId: f.invoiceId, connectionId: f.connectionId, delegationId: f.delegationId,
        paymentId: f.source.payment_id, transactionId: f.sourceAllocation.transaction_id,
        remotePaymentId: f.source.metadata.algapay_payment_id, currency: 'USD',
      } as Parameters<typeof cashEligibilityError>[2]['source'],
      amounts: { cash: 10000 },
    }, 'Adjustment', false, mode));
    expect(await quote('repayment')).toBe('missing_request_grant');
    expect(await quote('refund')).toBeNull();
    expect(await retry(f)).toMatchObject({ kind: 'rejected', code: 'source_unavailable' });
  }, 30_000);

  it('releases or retries after a confirmed refund failure, never on an unknown result', async () => {
    const f = await partlyPaidRepayment();
    await f.grantRecovery();
    const user = await staffUser(f);
    const release = async () => releaseAlgaPayRepayment(db, user, f.tenant, {
      adjustmentId: f.adjustment.adjustment_id, expectedRevision: (await heldDelegation(f)).revision,
    });
    const refundCalls = vi.spyOn(AlgaPayClient.prototype, 'createRefund');
    try {
      // Unknown: sent with a lost response, then parked.
      await control('algapay/faults/lost-response/arm', { operation: 'POST /refunds', mode: 'destroy' });
      expect(await dispatchRefund(f)).toMatchObject({ retried: 1 });
      expect(await release()).not.toMatchObject({ status: 'queued' });
      await f.commandQuery().update({ status: 'failed' });
      expect(await release()).not.toMatchObject({ status: 'queued' });
      expect(await commandsFor(f, 'payment_request.release_repayment')).toHaveLength(0);
    } finally {
      refundCalls.mockRestore();
    }

    const failed = await partlyPaidRepayment();
    await failed.grantRecovery();
    const actor = await staffUser(failed);
    const releaseFailed = async () => releaseAlgaPayRepayment(db, actor, failed.tenant, {
      adjustmentId: failed.adjustment.adjustment_id, expectedRevision: (await heldDelegation(failed)).revision,
    });
    await refuseRefund(failed);
    expect(await balanceDue(failed)).toBe(20000);
    expect(await readRepaymentWaits(db, failed.tenant, await heldDelegation(failed), failed.clientId))
      .toEqual([expect.objectContaining({ reason: 'refund_failed', needsAttention: true })]);

    expect(await releaseFailed()).toMatchObject({ status: 'queued' });
    expect(await dispatchOnly(failed, 'payment_request.release_repayment')).toMatchObject({ succeeded: 1 });
    const replacement = await heldDelegation(failed);
    expect(replacement.remote_request_id).not.toBe(failed.requestId);
    expect(replacement.coordination_state).toMatchObject({ repayment_outstanding_minor: 0 });
    expect(replacement.coordination_state?.repayment_hold_adjustment_id).toBeFalsy();
    expect(await providerClient(failed).getPaymentRequest(replacement.remote_request_id!))
      .toMatchObject({ amount: 20000, state: 'open' });
    expect(await readRepaymentWaits(db, failed.tenant, replacement, failed.clientId)).toEqual([]);

    // Retrying after the release closes the replacement through the same path.
    expect(await retry(failed)).toMatchObject({ kind: 'retry_accepted', attemptNumber: 2 });
    expect(await dispatchRefund(failed)).toMatchObject({ succeeded: 1 });
    expect((await providerClient(failed).getPaymentRequest(replacement.remote_request_id!)).state)
      .toBe('withdrawn');
    await failed.engine.pollEvents(failed.tenant, failed.connectionId);
    expect(await balanceDue(failed)).toBe(30000);
    expect(await failed.effects()).toHaveLength(1);
  }, 60_000);

  it('retries a confirmed failure without releasing, and a paid replacement settles a released one', async () => {
    const f = await partlyPaidRepayment();
    await f.grantRecovery();
    await refuseRefund(f);
    expect(await retry(f)).toMatchObject({ kind: 'retry_accepted' });
    expect(await dispatchRefund(f)).toMatchObject({ succeeded: 1 });
    await f.engine.pollEvents(f.tenant, f.connectionId);
    expect(await balanceDue(f)).toBe(30000);

    const paid = await partlyPaidRepayment();
    await paid.grantRecovery();
    await refuseRefund(paid);
    expect(await releaseAlgaPayRepayment(db, await staffUser(paid), paid.tenant, {
      adjustmentId: paid.adjustment.adjustment_id, expectedRevision: (await heldDelegation(paid)).revision,
    })).toMatchObject({ status: 'queued' });
    expect(await dispatchOnly(paid, 'payment_request.release_repayment')).toMatchObject({ succeeded: 1 });
    const requestId = (await heldDelegation(paid)).remote_request_id!;
    const { attempt } = await startPayment(paid, requestId, 20000);
    await completePayment(paid, attempt.attempt_id);
    await paid.engine.pollEvents(paid.tenant, paid.connectionId);
    expect(await balanceDue(paid)).toBe(0);
    expect((await heldDelegation(paid)).coordination_state).toMatchObject({
      repayment_outstanding_minor: 0, reconciliation_required: false,
    });
  }, 60_000);

  const attemptState = async (f: Fixture) =>
    (await f.ledger.attempts().latest(f.adjustment.adjustment_id, f.leg.leg_id))!.state;

  it.each(['an active payment', 'a close error'] as const)(
    'T019 a repayment refund waiting on %s stays never sent, then posts once', async cause => {
      const f = await partlyPaidRepayment();
      const refundCalls = vi.spyOn(AlgaPayClient.prototype, 'createRefund');
      try {
        const before = await attemptState(f);
        expect(before).not.toBe('unknown');
        if (cause === 'an active payment') {
          const { attempt } = await startPayment(f, f.requestId, 20000);
          expect(await dispatchRefund(f)).toMatchObject({ deferred: 1 });
          expect(await attemptState(f)).toBe(before);
          await control('algapay/actions/fail-collection-attempt', {
            connectionId: f.remoteConnectionId, requestId: f.requestId, attemptId: attempt.attempt_id,
          });
          await f.engine.pollEvents(f.tenant, f.connectionId);
        } else {
          await control('algapay/faults/lost-response/arm', {
            operation: 'POST /payment-requests/:id/withdraw', mode: 'destroy',
          });
          expect(await dispatchRefund(f)).toMatchObject({ retried: 1 });
          expect(await attemptState(f)).toBe(before);
        }
        expect(refundCalls).not.toHaveBeenCalled();
        expect(await redispatchRefund(f)).toMatchObject({ succeeded: 1 });
        expect(refundCalls).toHaveBeenCalledTimes(1);
      } finally {
        refundCalls.mockRestore();
      }
    }, 30_000);

  it('T019 a blocked repayment refund never asks to close the request', async () => {
    const f = await partlyPaidRepayment();
    await f.grantRecovery();
    const failure = failedRefund(f);
    await refuseRefund(f);
    // A second refund of the same payment is still queued when the first one succeeds late.
    const second = await f.submitAdjustment();
    expect(await f.deliver(failure)).toMatchObject({ status: 'applied' });
    const reads = vi.spyOn(AlgaPayClient.prototype, 'getPaymentRequest');
    const withdrawCalls = vi.spyOn(AlgaPayClient.prototype, 'withdrawPaymentRequest');
    const refundCalls = vi.spyOn(AlgaPayClient.prototype, 'createRefund');
    try {
      expect(await dispatchRefund(f)).toMatchObject({ deferred: 1 });
      expect(await f.cashCommands().where({ command_id: second.attempt.command_id }).first())
        .toMatchObject({ status: 'pending', last_error_code: 'refund_reconciliation_required' });
      expect((await f.ledger.attempts().latest(second.attempt.adjustment_id, second.attempt.leg_id))!.state)
        .not.toBe('unknown');
      for (const call of [reads, withdrawCalls, refundCalls]) expect(call).not.toHaveBeenCalled();
    } finally {
      reads.mockRestore();
      withdrawCalls.mockRestore();
      refundCalls.mockRestore();
    }
  }, 30_000);

  it('T019 a late success arriving while the request is being closed stops the retry', async () => {
    const f = await partlyPaidRepayment();
    await f.grantRecovery();
    const failure = failedRefund(f);
    await refuseRefund(f);
    expect(await retry(f)).toMatchObject({ kind: 'retry_accepted' });
    const read = AlgaPayClient.prototype.getPaymentRequest;
    const reads = vi.spyOn(AlgaPayClient.prototype, 'getPaymentRequest');
    reads.mockImplementationOnce(async function (this: AlgaPayClient, ...args) {
      const remote = await read.apply(this, args);
      expect(await f.deliver(failure)).toMatchObject({ status: 'applied' });
      return remote;
    });
    const refundCalls = vi.spyOn(AlgaPayClient.prototype, 'createRefund');
    try {
      await redispatchRefund(f);
      expect(reads).toHaveBeenCalled();
      expect(await attemptState(f)).not.toBe('unknown');
      await redispatchRefund(f);
      expect(refundCalls).not.toHaveBeenCalled();
    } finally {
      reads.mockRestore();
      refundCalls.mockRestore();
    }
  }, 30_000);

  it('T019 replays a lost acknowledgment unchanged and a saved one without any close call', async () => {
    const f = await partlyPaidRepayment();
    const refundCalls = vi.spyOn(AlgaPayClient.prototype, 'createRefund');
    const reads = vi.spyOn(AlgaPayClient.prototype, 'getPaymentRequest');
    const withdrawCalls = vi.spyOn(AlgaPayClient.prototype, 'withdrawPaymentRequest');
    try {
      await control('algapay/faults/lost-response/arm', { operation: 'POST /refunds', mode: 'destroy' });
      expect(await dispatchRefund(f)).toMatchObject({ retried: 1 });
      expect(await redispatchRefund(f)).toMatchObject({ succeeded: 1 });
      expect(refundCalls.mock.calls).toHaveLength(2);
      expect(refundCalls.mock.calls[1].slice(0, 2)).toEqual(refundCalls.mock.calls[0].slice(0, 2));
      expect(withdrawCalls).toHaveBeenCalledTimes(1);

      for (const call of [refundCalls, reads, withdrawCalls]) call.mockClear();
      await f.commandQuery().update({ status: 'pending', next_attempt_at: host.clock.now() });
      expect(await dispatchRefund(f)).toMatchObject({ succeeded: 1 });
      for (const call of [refundCalls, reads, withdrawCalls]) expect(call).not.toHaveBeenCalled();
    } finally {
      refundCalls.mockRestore();
      reads.mockRestore();
      withdrawCalls.mockRestore();
    }
  }, 30_000);

  /** Both ways the payer's balance reaches the late success: still held, or already released. */
  async function expectLateRepaymentSuccessHeld(f: Fixture) {
    expect(await paymentAmounts(f)).toEqual([-10000, 30000]);
    expect(await heldDelegation(f)).toMatchObject({ hosted_url: null, coordination_state: {
      repayment_hold_adjustment_id: f.adjustment.adjustment_id, repayment_outstanding_minor: 10000,
      reconciliation_required: true,
    } });
    expect(await balanceDue(f)).toBe(30000);
    expect(await verifyDirectDelegatedCollection(db, f.tenant, f.invoiceId)).toBeNull();
    expect(await readRepaymentWaits(db, f.tenant, await heldDelegation(f), f.clientId)).toEqual([]);
    const user = await staffUser(f);
    expect(await releaseAlgaPayRepayment(db, user, f.tenant, {
      adjustmentId: f.adjustment.adjustment_id, expectedRevision: (await heldDelegation(f)).revision,
    })).not.toMatchObject({ status: 'queued' });
  }

  it('T019 a late success before a release of the unchanged balance holds the repayment', async () => {
    const f = await partlyPaidRepayment();
    await f.grantRecovery();
    // The refund really happens at AlgaPay, which first reports it as failed.
    const create = AlgaPayClient.prototype.createRefund;
    let sent: Awaited<ReturnType<typeof create>> | undefined;
    const refundCalls = vi.spyOn(AlgaPayClient.prototype, 'createRefund');
    refundCalls.mockImplementationOnce(async function (this: AlgaPayClient, ...args) {
      sent = await create.apply(this, args);
      return sent;
    });
    try {
      expect(await dispatchRefund(f)).toMatchObject({ succeeded: 1 });
    } finally {
      refundCalls.mockRestore();
    }
    expect(await f.deliver(sent!, 'failed')).toMatchObject({ status: 'applied' });
    await f.engine.pollEvents(f.tenant, f.connectionId);
    await expectLateRepaymentSuccessHeld(f);
  }, 60_000);

  it('T019 a late success after a release of the unchanged balance holds the repayment', async () => {
    const f = await partlyPaidRepayment();
    await f.grantRecovery();
    const failure = failedRefund(f);
    await refuseRefund(f);
    expect(await releaseAlgaPayRepayment(db, await staffUser(f), f.tenant, {
      adjustmentId: f.adjustment.adjustment_id, expectedRevision: (await heldDelegation(f)).revision,
    })).toMatchObject({ status: 'queued' });
    expect(await dispatchOnly(f, 'payment_request.release_repayment')).toMatchObject({ succeeded: 1 });
    expect((await heldDelegation(f)).coordination_state?.repayment_hold_adjustment_id).toBeFalsy();

    expect(await f.deliver(failure)).toMatchObject({ status: 'applied' });
    expect(await f.deliver(failure)).toMatchObject({ status: 'applied' });
    await expectLateRepaymentSuccessHeld(f);
  }, 60_000);

  it.each(['queued', 'issued'] as const)('lets a retry win over a release that is %s', async stage => {
    const f = await partlyPaidRepayment();
    await f.grantRecovery();
    await refuseRefund(f);
    const user = await staffUser(f);
    const release = async () => releaseAlgaPayRepayment(db, user, f.tenant, {
      adjustmentId: f.adjustment.adjustment_id, expectedRevision: (await heldDelegation(f)).revision,
    });
    expect(await release()).toMatchObject({ status: 'queued' });
    const create = AlgaPayClient.prototype.createPaymentRequest;
    const createCalls = vi.spyOn(AlgaPayClient.prototype, 'createPaymentRequest');
    let issuedRequestId: string | undefined;
    if (stage === 'issued') {
      createCalls.mockImplementationOnce(async function (this: AlgaPayClient, ...args) {
        const issued = await create.apply(this, args);
        issuedRequestId = issued.request_id;
        expect(await retry(f)).toMatchObject({ kind: 'retry_accepted' });
        // The refund waits while the release may still be issuing.
        expect(await dispatchRefund(f)).toMatchObject({ deferred: 1 });
        return issued;
      });
    } else {
      expect(await retry(f)).toMatchObject({ kind: 'retry_accepted' });
      // The reverse order: no second release while the refund is in progress.
      expect(await release()).toMatchObject({ status: 'queued' });
    }
    try {
      expect(await dispatchOnly(f, 'payment_request.release_repayment')).toMatchObject({ parked: 1 });
      expect(createCalls).toHaveBeenCalledTimes(stage === 'issued' ? 1 : 0);
      if (issuedRequestId) {
        expect((await providerClient(f).getPaymentRequest(issuedRequestId)).state).toBe('withdrawn');
      }
      expect((await heldDelegation(f)).remote_request_id).toBe(f.requestId);
      expect(await release()).toEqual({ status: 'reconciliation_required' });
      expect(await redispatchRefund(f)).toMatchObject({ succeeded: 1 });
    } finally {
      createCalls.mockRestore();
    }
  }, 60_000);

  it('closes the replacement request for a second repayment after a release', async () => {
    const f = await partlyPaidRepayment();
    await f.grantRecovery();
    expect(await dispatchRefund(f)).toMatchObject({ succeeded: 1 });
    await f.engine.pollEvents(f.tenant, f.connectionId);
    await dispatchOnly(f, 'payment_request.read_status');
    expect(await releaseAlgaPayRepayment(db, await staffUser(f), f.tenant, {
      adjustmentId: f.adjustment.adjustment_id, expectedRevision: (await heldDelegation(f)).revision,
    })).toMatchObject({ status: 'queued' });
    expect(await dispatchOnly(f, 'payment_request.release_repayment')).toMatchObject({ succeeded: 1 });
    const replacementId = (await heldDelegation(f)).remote_request_id!;

    const second = await f.seedAdjustment(5000);
    const withdrawCalls = vi.spyOn(AlgaPayClient.prototype, 'withdrawPaymentRequest');
    try {
      expect(await dispatchRefund(f)).toMatchObject({ succeeded: 1 });
      expect(withdrawCalls).toHaveBeenCalledTimes(1);
      expect(withdrawCalls.mock.calls[0][0]).toBe(replacementId);
      await f.engine.pollEvents(f.tenant, f.connectionId);
      expect(await balanceDue(f)).toBe(35000);
      expect((await heldDelegation(f)).coordination_state?.repayment_hold_adjustment_id)
        .toBe(second.adjustment.adjustment_id);
    } finally {
      withdrawCalls.mockRestore();
    }
  }, 60_000);

  it('T021 closes an idle partly paid request, refunds once and rejects the old checkout', async () => {
    const f = await partlyPaidRepayment();
    const client = makeClientFactory()(f.accessToken, { writerGeneration: 1 });
    const old = await client.getPaymentRequest(f.requestId);
    expect(old).toMatchObject({ state: 'partially_paid', amount_remaining: 20000, active_attempt_id: null });
    expect(old.hosted_url).toBeTruthy();
    const withdrawCalls = vi.spyOn(AlgaPayClient.prototype, 'withdrawPaymentRequest');
    const refundCalls = vi.spyOn(AlgaPayClient.prototype, 'createRefund');
    try {
      expect(await dispatchRefund(f)).toMatchObject({ succeeded: 1 });
      expect(withdrawCalls).toHaveBeenCalledTimes(1);
      expect(refundCalls).toHaveBeenCalledTimes(1);
      expect(withdrawCalls.mock.invocationCallOrder[0]).toBeLessThan(refundCalls.mock.invocationCallOrder[0]);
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
      expect(withdrawCalls).toHaveBeenCalledTimes(1);
    } finally {
      withdrawCalls.mockRestore();
      refundCalls.mockRestore();
    }
  }, 30000);

  it('T021 preserves an in-flight stale checkout and withdraws the old request once idle', async () => {
    const f = await adjustmentFixture(30000, 10000, 'repayment', false, undefined, undefined, 50000);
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

  it.each(['event', 'snapshot'] as const)('T019 retains %s evidence before acknowledgment and replays it on the original command', async path => {
    const f = await adjustmentFixture(50000, 10000, 'refund', false, 'qbo');
    await recordRecoveryEvidence(f, path, 'before dispatch');
    await control('algapay/faults/lost-response/arm', { operation: 'POST /refunds', mode: 'destroy' });
    expect((await f.engine.dispatchOutbox(f.tenant, f.connectionId)).retried).toBe(1);
    const original = await f.commandQuery().first();
    expect(original.payload.remote_transaction_id).toBeUndefined();
    await f.grantRecovery();
    const refused = { retry: await retry(f), convert: await convert(f), release: await release(f) };
    expect(refused).toMatchObject({
      retry: { code: 'ineligible' }, convert: { code: 'ineligible' }, release: { code: 'ineligible' },
    });
    await recordRecoveryEvidence(f, path, 'lost acknowledgment and refused recovery', refused);
    expect(await f.ledger.attempts().latest(f.adjustment.adjustment_id, f.leg.leg_id))
      .toMatchObject({ state: 'unknown', command_id: original.command_id, resolved_at: null });
    const [{ state }] = await db.transaction(trx => inspectAlgaPayAdjustmentSettlements(trx, f.tenant, f.invoiceId));
    expect(calculateSettlementCapacity(state, 'credit')).toMatchObject({
      maximumGross: 40000, invoice: { reserved: 10000 },
    });
    if (path === 'event') await f.engine.pollEvents(f.tenant, f.connectionId);
    else await f.engine.repairFromSnapshot(f.tenant, f.connectionId);
    expect(await f.effects()).toHaveLength(0);
    expect(await f.payments()).toHaveLength(1);
    expect(await f.ledger.legs().findOne({ leg_id: f.leg.leg_id })).toMatchObject({ state: 'unknown' });
    const deferred = await db('algapay_transaction_identities').where({
      tenant: f.tenant, transaction_kind: 'refund_awaiting_identity',
    }).first();
    expect(deferred).toMatchObject({ applied_at: null });
    const connection = db('algapay_connections').where({ tenant: f.tenant, connection_id: f.connectionId });
    const { status: connectedStatus } = await connection.clone().first('status');
    await connection.clone().update({ status: path === 'event' ? 'offline' : 'disconnected' });
    await f.commandQuery().update({ next_attempt_at: host.clock.now() });
    expect((await f.engine.dispatchOutbox(f.tenant, f.connectionId)).succeeded).toBe(0);
    expect(await f.payments()).toEqual([f.source]);
    expect(await f.cashCommands()).toHaveLength(1);
    await recordRecoveryEvidence(f, path, 'transport unavailable');
    await connection.clone().update({ status: connectedStatus });
    // Simulate a lease lost when the original worker exited. A new engine
    // resumes from the database with the same provider command.
    await f.commandQuery().update({
      status: 'in_flight', next_attempt_at: host.clock.now(),
      updated_at: new Date(host.clock.now().getTime() - 600_000),
    });
    admission.enabled = false;
    const closedRelease = await release(f);
    expect(closedRelease).toMatchObject({ code: 'disabled' });
    await recordRecoveryEvidence(f, path, 'before restart with admission closed', closedRelease);
    const registry = createAlgaPaySyncHandlerRegistry();
    registerAlgaPayMoneyPostingHandlers(registry);
    registerAlgaPayRefundHandlers(registry);
    const restarted = makeMoneyEngine({ registry });
    const probe = { connectionId: f.connectionId, heldLocks: [] as number[] };
    credentialLockProbes.set(f.tenant, probe);
    const dispatch = await restarted.dispatchOutbox(f.tenant, f.connectionId);
    expect(dispatch.succeeded).toBe(1);
    expect(probe.heldLocks).toEqual([0, 0]);
    credentialLockProbes.delete(f.tenant);
    expect(await adjustmentAccounting(f.tenant)).toMatchObject([
      { operation: 'algapay_cash_correction', target_organisation_id: 'company-a' },
    ]);
    expect(refundRequests).toEqual([
      { key: original.idempotency_key, body: expect.any(String) },
      refundRequests[0],
    ]);
    await recordRecoveryEvidence(f, path, 'reconnected and replayed original POST');
    expect(await f.effects()).toHaveLength(2);
    expect(await f.payments()).toHaveLength(2);
    expect(await f.cashCommands()).toHaveLength(1);
    expect(await f.commandQuery().first()).toMatchObject({
      command_id: original.command_id, idempotency_key: original.idempotency_key,
      payload: { ...original.payload, remote_transaction_id: deferred.transaction_id },
    });
    if (path === 'event') {
      expect(await db('algapay_event_inbox').where({ tenant: f.tenant, event_id: deferred.first_event_id }).first())
        .toMatchObject({ status: 'applied' });
    }
    await f.engine.repairFromSnapshot(f.tenant, f.connectionId);
    expect(await f.effects()).toHaveLength(2);
    await f.engine.repairFromSnapshot(f.tenant, f.connectionId);
    expect(await f.payments()).toHaveLength(2);
    await recordRecoveryEvidence(f, path, 'after duplicate snapshots');
  }, 30_000);

  it.each(['event', 'snapshot'] as const)('T019 queues accounting when a failure delivery posts a stored success before replay through %s', async path => {
    const f = await adjustmentFixture(50000, 10000, 'refund', false, 'qbo');
    await control('algapay/faults/lost-response/arm', { operation: 'POST /refunds', mode: 'destroy' });
    expect((await f.engine.dispatchOutbox(f.tenant, f.connectionId)).retried).toBe(1);
    await f.engine.pollEvents(f.tenant, f.connectionId);
    expect(await f.effects()).toHaveLength(0);
    // The acknowledgment is durable, but its worker exits before replaying.
    const refund = await f.providerRefund();
    await f.ack(refund);
    const cursor = await db('algapay_event_cursors').where({ tenant: f.tenant, connection_id: f.connectionId }).first();
    // This failure has no route of its own, so it cannot match the command.
    // The stored success can, and is posted while handling this delivery.
    const identity = {
      transaction_id: refund.transaction_id, allocation_id: refund.allocation_id,
      original_transaction_id: refund.original_transaction_id, payment_id: refund.payment_id,
      amount: refund.amount, currency: refund.currency, reason: refund.reason, status: 'failed' as const,
    };
    const failure: AlgaPayEventEnvelope = {
      event_id: randomUUID(), sequence: Number(cursor.last_sequence) + 1,
      schema_version: ALGAPAY_SCHEMA_VERSION, revision: 1, occurred_at: host.clock.now().toISOString(),
      type: 'refund.failed', request_id: null, external_reference: null,
      payload: { refund_id: refund.refund_id, ...identity },
    };
    const snapshot = {
      snapshot_id: randomUUID(), generated_at: new Date(host.clock.now().getTime() + 1).toISOString(),
      high_water_cursor: cursor.cursor, high_water_sequence: Number(cursor.last_sequence),
      open_payment_requests: [], transactions: [], page_count: 1,
      reversals: [{
        ...identity, kind: 'refund' as const, reversal_id: `reversal_${refund.refund_id}`,
        request_id: null, external_reference: null, occurred_at: host.clock.now().toISOString(),
      }],
    };
    const engine = makeMoneyEngine({
      clientFactory: () => ({
        listEvents: async () => ({ data: [failure], has_more: false }),
        fetchCompleteSnapshot: async () => snapshot,
      }) as unknown as AlgaPayClient,
    });
    if (path === 'event') await engine.pollEvents(f.tenant, f.connectionId);
    else await engine.repairFromSnapshot(f.tenant, f.connectionId);
    expect(await f.payments()).toHaveLength(2);
    expect(await f.effects()).toHaveLength(2);
    expect(await adjustmentAccounting(f.tenant)).toMatchObject([
      { operation: 'algapay_cash_correction', target_organisation_id: 'company-a' },
    ]);
  }, 30_000);

  it.each(['event', 'snapshot', 'historical review'] as const)(
    'T019 two partials with lost acknowledgments recover both POSTs through %s',
    async path => {
      const f = await adjustmentFixture(50000, 10000, 'refund', true);
      const other = await f.submitAdjustment();
      const queued = await f.submitAdjustment();
      const second = () => f.cashCommands().where({ command_id: other.command.command_id });
      const unsent = () => f.cashCommands().where({ command_id: queued.command.command_id });
      const first = await f.commandQuery().first();
      const later = new Date('2099-01-01');
      await second().update({ next_attempt_at: later });
      await unsent().update({ next_attempt_at: later });
      const loseResponse = () => control('algapay/faults/lost-response/arm', { operation: 'POST /refunds', mode: 'destroy' });
      await loseResponse();
      expect(await f.engine.dispatchOutbox(f.tenant, f.connectionId)).toMatchObject({ retried: 1 });
      await f.commandQuery().update({ next_attempt_at: later });
      await second().update({ next_attempt_at: host.clock.now() });
      await loseResponse();
      expect(await f.engine.dispatchOutbox(f.tenant, f.connectionId)).toMatchObject({ retried: 1 });
      const refund = await f.providerRefund();
      expect(await f.deliver({ ...refund, request_id: 'incorrect_request' })).toMatchObject({ status: 'quarantined' });
      const reviews = refundIdentityReviews(f);
      const [review] = await reviews();
      const commands = [first.command_id, other.command.command_id];
      expect(review).toMatchObject({
        status: 'open',
        history: [{ metadata: {
          refund_scope_commands: expect.arrayContaining(commands),
          acknowledgment_replay_commands: expect.arrayContaining(commands),
          refund_unsent_commands: [queued.command.command_id],
        } }],
      });
      expect(review.history[0].metadata.acknowledgment_replay_commands).toHaveLength(2);
      if (path === 'historical review') {
        const { acknowledgment_replay_commands: _replay, ...metadata } = review.history[0].metadata;
        await reviews().update({
          dedupe_key: refundScopeDedupeKey(f.sourceAllocation.transaction_id),
          history: JSON.stringify([{ ...review.history[0], metadata }]),
        });
      }

      const inspect = () => db.transaction(trx => inspectAlgaPayAdjustmentSettlements(trx, f.tenant, f.invoiceId));
      await expect(inspect()).rejects.toThrow('Reconcile the conflicting AlgaPay refund identity');
      expect(await convert(f)).toMatchObject({ code: 'source_unavailable' });
      await recordRecoveryEvidence(f, `two lost acknowledgments ${path}`, 'before restart');
      const registry = createAlgaPaySyncHandlerRegistry();
      registerAlgaPayMoneyPostingHandlers(registry);
      registerAlgaPayRefundHandlers(registry);
      const restarted = makeMoneyEngine({ registry });
      await f.cashCommands().update({ next_attempt_at: host.clock.now() });
      const initialRequests = refundRequests.slice();
      expect(await restarted.dispatchOutbox(f.tenant, f.connectionId)).toMatchObject({ succeeded: 2, deferred: 1 });
      expect(refundRequests.slice(initialRequests.length)).toHaveLength(2);
      expect(refundRequests.slice(initialRequests.length)).toEqual(expect.arrayContaining(initialRequests.slice(0, 2)));
      expect(await unsent().first()).toMatchObject({ status: 'pending', attempt_count: 0 });
      expect(await f.payments()).toEqual([f.source]);
      expect(await f.effects()).toEqual([]);
      expect(await reviews()).toMatchObject([{ status: 'open' }]);
      await recordRecoveryEvidence(f, `two lost acknowledgments ${path}`, 'after both acknowledgment replays');

      const { payload } = await second().first();
      const otherRefund = {
        ...refund, refund_id: payload.remote_refund_id, transaction_id: payload.remote_transaction_id,
        allocation_id: payload.remote_allocation_id,
      };
      async function confirm(confirmed: Refund) {
        host.clock.advance(10);
        if (path !== 'snapshot') {
          expect(await f.deliver(confirmed)).toMatchObject({ status: 'applied' });
          return;
        }
        const { snapshot, apply } = failedRefundSnapshot(f, confirmed);
        await apply({ ...snapshot, reversals: [{
          ...snapshot.reversals[0], status: 'succeeded', reversal_id: confirmed.refund_id,
        }] });
      }
      const ordered = path === 'snapshot' ? [otherRefund, refund] : [refund, otherRefund];
      await confirm(ordered[0]);
      const partial = await reviews();
      expect(partial).toMatchObject([{ status: 'open', history: [
        { action: 'detected' }, { action: 'refund_observation_verified' },
      ] }]);
      await confirm(ordered[0]);
      expect(await reviews()).toEqual(partial);
      await expect(inspect()).rejects.toThrow('Reconcile the conflicting AlgaPay refund identity');
      expect(await f.payments()).toHaveLength(2);
      await recordRecoveryEvidence(f, `two lost acknowledgments ${path}`, 'one candidate verified');

      await confirm(ordered[1]);
      const resolved = await reviews();
      expect(resolved).toMatchObject([{ status: 'resolved', history: [
        ...partial[0].history, { action: 'refund_identity_verified' },
      ] }]);
      for (const confirmed of ordered) await confirm(confirmed);
      expect(await reviews()).toEqual(resolved);
      for (const attempt of [f.attempt, other.attempt]) {
        const effects = await f.ledger.effects().findMany({ attempt_id: attempt.attempt_id });
        expect(effects.map(effect => [effect.effect_kind, Number(effect.amount_minor)]).sort()).toEqual([
          ['cash_reversal', 10000], ['consumed_adjustment', 10000],
        ]);
      }
      expect((await f.payments()).map(row => Number(row.amount)).sort((a, b) => a - b)).toEqual([-10000, -10000, 50000]);
      await expectBalances(f, 30000, 20000, 0);
      const quote = await db.transaction(trx => quoteAlgaPayAdjustmentForInput(trx, f.tenant, {
        source: { invoiceId: f.invoiceId, connectionId: f.connectionId, paymentId: f.source.payment_id,
          allocationId: f.sourceAllocation.allocation_id },
        mode: 'refund', gross: 20000, cash: 20000, futureCredit: 0, reason: 'Synthetic requote',
        selection: { kind: 'lines', lines: [{ lineId: f.itemId, kind: 'gross', gross: 20000 }] },
      }, refund.currency));
      expect(quote).toMatchObject({ kind: 'quoted', quote: {
        capacity: { maximumGross: 20000, invoice: { reversed: 20000, reserved: 10000 } },
        current: { amountDue: 0, availableFutureCredit: 0 },
      } });
      expect(refundRequests).toHaveLength(initialRequests.length + 2);
      await recordRecoveryEvidence(f, `two lost acknowledgments ${path}`, 'both verified with quote restored');
    },
    30_000,
  );

  it.each(['both acknowledged', 'one lost', 'one lost with exact transaction'] as const)(
    'T019 overlapping financial candidates require both outcomes (%s)',
    async path => {
      const f = await adjustmentFixture(50000, 10000, 'refund', true);
      const other = await f.submitAdjustment();
      const second = () => f.cashCommands().where({ command_id: other.command.command_id });
      const first = await f.commandQuery().first();
      const later = new Date('2099-01-01');
      await second().update({ next_attempt_at: later });
      const lost = path !== 'both acknowledged';
      if (lost) await control('algapay/faults/lost-response/arm', { operation: 'POST /refunds', mode: 'destroy' });
      expect(await f.engine.dispatchOutbox(f.tenant, f.connectionId))
        .toMatchObject(lost ? { retried: 1 } : { succeeded: 1 });
      await f.commandQuery().update({ next_attempt_at: later });
      await second().update({ next_attempt_at: host.clock.now() });
      expect(await f.engine.dispatchOutbox(f.tenant, f.connectionId)).toMatchObject({ succeeded: 1 });
      const refund = await f.providerRefund();
      const { payload } = await second().first();
      const otherRefund = {
        ...refund, refund_id: payload.remote_refund_id, transaction_id: payload.remote_transaction_id,
        allocation_id: payload.remote_allocation_id,
      };
      const observation = lost ? {
        ...refund, request_id: 'wrong_request',
        transaction_id: path === 'one lost' ? 'wrong_transaction' : refund.transaction_id,
      } : { ...refund, allocation_id: otherRefund.allocation_id };
      expect(await f.deliver(observation)).toMatchObject({ status: 'quarantined' });
      const reviews = refundIdentityReviews(f);
      const [before] = await reviews();
      expect(before).toMatchObject({ status: 'open', history: [{ metadata: {
        refund_scope_commands: expect.arrayContaining([first.command_id, other.command.command_id]),
        acknowledgment_replay_commands: lost ? [first.command_id] : [],
      } }] });
      expect(before.history[0].metadata.refund_scope_commands).toHaveLength(2);
      const inspect = () => db.transaction(trx => inspectAlgaPayAdjustmentSettlements(trx, f.tenant, f.invoiceId));
      await expect(inspect()).rejects.toThrow('Reconcile the conflicting AlgaPay refund identity');
      expect(await f.payments()).toEqual([f.source]);
      await recordRecoveryEvidence(f, `overlapping financial candidates ${path}`, 'quarantined');
      if (lost) {
        const posts = refundRequests.length;
        await f.commandQuery().update({ next_attempt_at: host.clock.now() });
        expect(await f.engine.dispatchOutbox(f.tenant, f.connectionId)).toMatchObject({ succeeded: 1 });
        expect(refundRequests.slice(posts)).toEqual([refundRequests[0]]);
        expect(await reviews()).toEqual([before]);
        expect(await f.payments()).toEqual([f.source]);
      }

      const ordered = path === 'one lost' ? [otherRefund, refund] : [refund, otherRefund];
      const confirm = async (confirmed: Refund) => {
        host.clock.advance(10);
        expect(await f.deliver(confirmed)).toMatchObject({ status: 'applied' });
      };
      await confirm(ordered[0]);
      const partial = await reviews();
      expect(partial).toMatchObject([{ discrepancy_id: before.discrepancy_id, status: 'open', history: [
        ...before.history, { action: 'refund_observation_verified', metadata: {
          command_id: path === 'one lost' ? other.command.command_id : first.command_id,
          detection_indexes: [], candidate_detection_indexes: [0],
        } },
      ] }]);
      expect(await f.payments()).toHaveLength(2);
      await expect(inspect()).rejects.toThrow('Reconcile the conflicting AlgaPay refund identity');
      await confirm(ordered[0]);
      expect(await reviews()).toEqual(partial);
      await recordRecoveryEvidence(f, `overlapping financial candidates ${path}`, 'only one candidate verified');

      await confirm(ordered[1]);
      const complete = await reviews();
      expect(complete).toMatchObject([{ discrepancy_id: before.discrepancy_id, status: 'resolved', history: [
        ...partial[0].history, { action: 'refund_identity_verified' },
      ] }]);
      host.clock.advance(10);
      const { snapshot, apply } = failedRefundSnapshot(f, refund);
      const reversals = ordered.map(confirmed => ({
        ...failedRefundSnapshot(f, confirmed).snapshot.reversals[0], status: 'succeeded', reversal_id: confirmed.refund_id,
      }));
      await apply({ ...snapshot, reversals });
      for (const confirmed of ordered) await confirm(confirmed);
      expect(await reviews()).toEqual(complete);
      for (const attempt of [f.attempt, other.attempt]) {
        const effects = await f.ledger.effects().findMany({ attempt_id: attempt.attempt_id });
        expect(effects.map(effect => [effect.effect_kind, Number(effect.amount_minor)]).sort()).toEqual([
          ['cash_reversal', 10000], ['consumed_adjustment', 10000],
        ]);
      }
      expect((await f.payments()).map(row => Number(row.amount)).sort((a, b) => a - b)).toEqual([-10000, -10000, 50000]);
      await expectBalances(f, 30000, 20000, 0);
      const quote = await db.transaction(trx => quoteAlgaPayAdjustmentForInput(trx, f.tenant, {
        source: { invoiceId: f.invoiceId, connectionId: f.connectionId, paymentId: f.source.payment_id,
          allocationId: f.sourceAllocation.allocation_id },
        mode: 'refund', gross: 30000, cash: 30000, futureCredit: 0, reason: 'Synthetic requote',
        selection: { kind: 'lines', lines: [{ lineId: f.itemId, kind: 'gross', gross: 30000 }] },
      }, refund.currency));
      expect(quote).toMatchObject({ kind: 'quoted', quote: {
        capacity: { maximumGross: 30000, invoice: { reversed: 20000, reserved: 0 } },
        current: { amountDue: 0, availableFutureCredit: 0 },
      } });
      expect(refundRequests).toHaveLength(lost ? 4 : 3);
      await recordRecoveryEvidence(f, `overlapping financial candidates ${path}`, 'both verified and quote restored');
    },
    30_000,
  );

  it('T019 repair replays a lost acknowledgment after one conflicting success', async () => {
    const f = await adjustmentFixture(50000, 10000, 'refund', true);
    const independent = await adjustmentFixture(50000, 10000, 'refund', { submit: true, scope: f });
    const failure = await failCash(independent);
    await independent.deliver({ ...failure, allocation_id: 'independent_wrong_allocation' });
    const independentHistory = await refundIdentityReviews(independent)();
    expect(independentHistory).toMatchObject([{ status: 'open' }]);
    const original = await f.commandQuery().first();
    await control('algapay/faults/lost-response/arm', { operation: 'POST /refunds', mode: 'destroy' });
    expect(await f.engine.dispatchOutbox(f.tenant, f.connectionId)).toMatchObject({ retried: 1 });
    const refund = await f.providerRefund();
    expect(await f.deliver({ ...refund, request_id: 'incorrect_request' })).toMatchObject({ status: 'quarantined' });
    const reviews = refundIdentityReviews(f);
    expect(await reviews()).toMatchObject([{ status: 'open' }]);
    for (const recover of [retry, convert, release]) {
      expect(await recover(f)).toMatchObject({ code: 'source_unavailable' });
    }
    expect(await f.effects()).toEqual([]);
    await recordRecoveryEvidence(f, 'single conflict', 'before restart');

    const registry = createAlgaPaySyncHandlerRegistry();
    registerAlgaPayMoneyPostingHandlers(registry);
    registerAlgaPayRefundHandlers(registry);
    const restarted = makeMoneyEngine({ registry });
    await f.commandQuery().update({ next_attempt_at: host.clock.now() });
    expect(await restarted.dispatchOutbox(f.tenant, f.connectionId)).toMatchObject({ succeeded: 1 });
    expect(refundRequests).toEqual(Array(3).fill(refundRequests[0]));
    expect(await f.commandQuery().first()).toMatchObject({
      command_id: original.command_id, idempotency_key: original.idempotency_key,
      payload: { ...original.payload, remote_transaction_id: refund.transaction_id },
    });
    expect(await f.effects()).toEqual([]);
    expect(await reviews()).toMatchObject([{ status: 'open' }]);
    await verifyOrdinaryRefund(f, refund, 'snapshot');
    expect(await refundIdentityReviews(independent)()).toEqual(independentHistory);
    expect(await convert(independent)).toMatchObject({ code: 'source_unavailable' });
    await recordRecoveryEvidence(f, 'single conflict', 'after replay and authoritative verification');
  }, 30_000);

  function refundIdentityReviews(f: AdjustmentFixture) {
    return () => db('algapay_reconciliation_discrepancies').where({
      tenant: f.tenant, connection_id: f.connectionId, conflict_kind: 'identity',
      original_transaction_id: f.sourceAllocation.transaction_id,
    }).whereRaw("starts_with(dedupe_key, 'refund_identity')").orderBy('discrepancy_id');
  }

  async function verifyOrdinaryRefund(
    f: AdjustmentFixture, refund: Refund, path: 'event' | 'snapshot', replayStranded = false,
  ) {
    const reviews = refundIdentityReviews(f);
    const [before] = await reviews();
    host.clock.advance(10);
    const { snapshot, apply } = failedRefundSnapshot(f, refund);
    const event = { event_id: randomUUID(), sequence: ++syntheticSequence };
    const occurredAt = host.clock.now().toISOString();
    const verify = () => path === 'event'
      ? f.deliver(refund, 'succeeded', undefined, false, occurredAt, event)
      : apply({
        ...snapshot,
        reversals: [{ ...snapshot.reversals[0], status: 'succeeded', reversal_id: refund.refund_id }],
      });
    async function assertVerified() {
      const verified = await reviews();
      expect(verified).toMatchObject([{
        discrepancy_id: before.discrepancy_id, status: 'resolved',
        history: [...before.history, { action: 'refund_identity_verified', metadata: { command_id: f.attempt.command_id } }],
      }]);
      return verified;
    }
    await verify();
    await recordRecoveryEvidence(f, `ordinary verification ${path}`, 'after matched success');
    await assertVerified();
    if (replayStranded) {
      // Reproduce the old state with posted cash and a stranded review.
      await reviews().where({ discrepancy_id: before.discrepancy_id }).update({
        status: 'open', resolved_at: null, resolved_by: null, history: JSON.stringify(before.history),
      });
      await verify();
    }
    const verified = await assertVerified();
    const quote = await db.transaction(trx => quoteAlgaPayAdjustmentForInput(trx, f.tenant, {
      source: { invoiceId: f.invoiceId, connectionId: f.connectionId, paymentId: f.source.payment_id,
        allocationId: f.sourceAllocation.allocation_id },
      mode: 'refund', gross: 40000, cash: 40000, futureCredit: 0, reason: 'Synthetic requote',
      selection: { kind: 'lines', lines: [{ lineId: f.itemId, kind: 'gross', gross: 40000 }] },
    }, refund.currency));
    expect(quote).toMatchObject({
      kind: 'quoted', quote: { capacity: { maximumGross: 40000 }, current: { amountDue: 0, availableFutureCredit: 0 } },
    });
    await verify();
    expect(await reviews()).toEqual(verified);
    expect(await f.effects()).toEqual(expect.arrayContaining([
      expect.objectContaining({ effect_kind: 'cash_reversal', amount_minor: '10000' }),
      expect.objectContaining({ effect_kind: 'consumed_adjustment', amount_minor: '10000' }),
    ]));
    expect(await f.effects()).toHaveLength(2);
    expect((await f.payments()).map(row => Number(row.amount)).sort((a, b) => a - b)).toEqual([-10000, 50000]);
    await expectBalances(f, 40000, 10000, 0);
  }

  it.each(['event', 'snapshot'] as const)('T019 repair verifies pre-final identity through ordinary %s success', async path => {
    const f = await adjustmentFixture(50000, 10000, 'refund', true);
    const independent = await adjustmentFixture(50000, 10000, 'refund', { submit: true, scope: f });
    const failure = await failCash(independent);
    await independent.deliver({ ...failure, allocation_id: 'independent_wrong_allocation' });
    const independentHistory = await refundIdentityReviews(independent)();
    expect(independentHistory).toMatchObject([{ status: 'open' }]);
    expect(await f.engine.dispatchOutbox(f.tenant, f.connectionId)).toMatchObject({ succeeded: 1 });
    const refund = await f.providerRefund();
    expect(await f.deliver({ ...refund, allocation_id: 'wrong_refund_allocation' })).toMatchObject({ status: 'quarantined' });
    expect(await refundIdentityReviews(f)()).toMatchObject([{ status: 'open' }]);
    expect(await f.effects()).toEqual([]);
    await verifyOrdinaryRefund(f, refund, path, true);
    expect(await refundIdentityReviews(independent)()).toEqual(independentHistory);
    expect(await convert(independent)).toMatchObject({ code: 'source_unavailable' });
  }, 30_000);

  it('T019 keeps cash reserved through acknowledgment and quarantines conflicting evidence', async () => {
    const f = await adjustmentFixture(50000, 10000, 'refund');
    await recordRecoveryEvidence(f, 'acknowledgment', 'before dispatch');
    expect((await f.engine.dispatchOutbox(f.tenant, f.connectionId)).succeeded).toBe(1);
    expect(await f.payments()).toEqual([f.source]);
    expect(await f.effects()).toEqual([]);
    expect(await f.ledger.attempts().latest(f.adjustment.adjustment_id, f.leg.leg_id))
      .toMatchObject({ state: 'unknown', resolved_at: null, outcome_evidence: null });
    await recordRecoveryEvidence(f, 'acknowledgment', 'acknowledged and awaiting financial evidence');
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
    expect(await f.ledger.legs().findOne({ leg_id: f.leg.leg_id })).toMatchObject({ state: 'unknown' });
    await f.engine.pollEvents(f.tenant, f.connectionId);
    expect(await f.effects()).toHaveLength(2);
    await recordRecoveryEvidence(f, 'acknowledgment', 'after matched success event');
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

  type AdjustmentFixture = Awaited<ReturnType<typeof adjustmentFixture>>;

  function adjustmentDetail(f: AdjustmentFixture) {
    return readAlgaPayAdjustment(db, f.tenant, f.user, f.adjustment.adjustment_id, admission.enabled);
  }

  function recoveryInput(f: AdjustmentFixture, attempt = f.attempt) {
    return { adjustmentId: f.adjustment.adjustment_id, legId: attempt.leg_id, failedAttemptId: attempt.attempt_id };
  }

  function retry(f: AdjustmentFixture, attempt = f.attempt) {
    return retryAlgaPayAdjustmentLeg(db, f.tenant, f.user, recoveryInput(f, attempt));
  }

  function convert(f: AdjustmentFixture) {
    return convertAlgaPayAdjustmentLeg(db, f.tenant, f.user, recoveryInput(f));
  }

  function failedRefund(f: AdjustmentFixture): Refund {
    return {
      refund_id: 'failed_refund', transaction_id: 'failed_refund_transaction', allocation_id: 'failed_refund_allocation',
      payment_id: f.source.metadata.algapay_payment_id, original_transaction_id: f.sourceAllocation.transaction_id,
      external_reference: f.invoiceId, request_id: f.requestId,
      amount: Number(f.leg.reserved_minor), currency: f.adjustment.currency_code,
      reason: 'Synthetic failure', status: 'failed', created_at: host.clock.now().toISOString(), settled_at: null,
    };
  }

  /** Closes the request, sends the refund and receives confirmed failure evidence. */
  async function refuseRefund(f: AdjustmentFixture) {
    const failure = failedRefund(f);
    const refundCalls = vi.spyOn(AlgaPayClient.prototype, 'createRefund').mockResolvedValueOnce(failure);
    try {
      expect(await f.engine.dispatchOutbox(f.tenant, f.connectionId, { operations: ['refund.create'] }))
        .toMatchObject({ succeeded: 1 });
    } finally {
      refundCalls.mockRestore();
    }
    expect(await f.deliver(failure, 'failed')).toMatchObject({ status: 'applied' });
  }

  async function failCash(f: AdjustmentFixture) {
    const failure = failedRefund(f);
    await f.ack(failure);
    expect(await f.deliver(failure, 'failed')).toMatchObject({ status: 'applied' });
    return failure;
  }

  const release = (f: AdjustmentFixture, resolution = 'Finance confirmed abandonment after the failed refund') =>
    releaseAlgaPayAdjustmentLeg(db, f.tenant, f.user, {
      adjustmentId: f.adjustment.adjustment_id, legId: f.leg.leg_id, failedAttemptId: f.attempt.attempt_id, resolution,
    });

  it.each([
    ['retry', 'event'],
    ['conversion', 'snapshot'],
    ['release', 'event'],
  ] as const)('T019 holds %s after route-less success contradicts a failure and reconciles by %s', async (operation, path) => {
    const recover = { retry, conversion: convert, release }[operation];
    const f = await adjustmentFixture(50000, 10000, 'refund', true);
    let failure: Refund;
    if (path === 'snapshot') {
      failure = await f.providerRefund();
      await f.ack(failure);
      await expect(f.deliver(failure, 'failed')).resolves.toMatchObject({ status: 'applied' });
    } else {
      failure = await failCash(f);
    }
    const before = await f.ledger.attempts().latest(f.adjustment.adjustment_id, f.leg.leg_id);
    const routeLess = { ...failure, request_id: null, external_reference: null };
    await expect(f.deliver(routeLess)).resolves.toEqual({ status: 'ignored' });
    await expect(f.deliver(routeLess)).resolves.toEqual({ status: 'ignored' });
    // A replay of the earlier failure cannot remove the hold.
    await expect(f.deliver(failure, 'failed')).resolves.toMatchObject({ status: 'applied' });
    const posting = () => db('algapay_transaction_identities').where({
      tenant: f.tenant, connection_id: f.connectionId, transaction_id: failure.transaction_id,
    }).first();
    const held = await posting();
    expect(held).toMatchObject({
      transaction_kind: 'refund_failed',
      metadata: { deferred_refund_success: {
        eventId: expect.any(String), evidence: { status: 'succeeded', requestId: null, externalReference: null },
      } },
    });
    const pendingEvent = () => db('algapay_event_inbox').where({
      tenant: f.tenant, connection_id: f.connectionId, event_id: held.metadata.deferred_refund_success.eventId,
    }).first();
    expect(await pendingEvent()).toMatchObject({ status: 'ignored' });
    expect(await recover(f)).toMatchObject({ kind: 'rejected', code: 'source_unavailable' });
    await expect(db.transaction(trx => inspectAlgaPayAdjustmentSettlements(trx, f.tenant, f.invoiceId))).rejects
      .toThrow('Reconcile pending AlgaPay refund success evidence.');
    expect(await f.ledger.attempts().latest(f.adjustment.adjustment_id, f.leg.leg_id)).toEqual(before);
    expect(await f.payments()).toEqual([f.source]);
    expect(await f.cashCommands()).toHaveLength(1);

    if (path === 'snapshot') {
      await f.engine.repairFromSnapshot(f.tenant, f.connectionId);
      await f.engine.repairFromSnapshot(f.tenant, f.connectionId);
    }
    await expect(f.deliver(failure)).resolves.toMatchObject({ status: 'applied' });
    await expect(f.deliver(failure)).resolves.toMatchObject({ status: 'applied' });
    expect(await pendingEvent()).toMatchObject({ status: 'applied' });
    expect(await posting()).toMatchObject({ transaction_kind: 'refund' });
    expect((await posting()).metadata).not.toHaveProperty('deferred_refund_success');
    expect(await f.payments()).toHaveLength(2);
    await expectOrdinaryLateRefund(f);
    expect(await db('transactions').where({ tenant: f.tenant, invoice_id: f.invoiceId, type: 'payment_reversal' }))
      .toHaveLength(1);
    expect(await db('algapay_reconciliation_discrepancies').where({
      tenant: f.tenant, dedupe_key: `refund_contradictory_success:${f.attempt.attempt_id}`,
    })).toMatchObject([{ status: 'open', history: [{ metadata: { failure_event_id: before!.outcome_evidence!.event_id } }] }]);
    expect(await recover(f)).toMatchObject({ kind: 'rejected', code: 'source_unavailable' });
  }, 30_000);

  it('T019 resolves deferred success only with a fresh matching failure snapshot', async () => {
    const f = await adjustmentFixture(50000, 10000, 'refund', true);
    const failure = await failCash(f);
    const routeLess = { ...failure, request_id: null, external_reference: null };
    const deferredEvent = { event_id: randomUUID(), sequence: ++syntheticSequence };
    const deliverDeferred = () => f.deliver(routeLess, 'succeeded', undefined, false, failure.created_at, deferredEvent);
    expect(await deliverDeferred()).toMatchObject({ status: 'ignored' });
    const posting = () => db('algapay_transaction_identities').where({
      tenant: f.tenant, connection_id: f.connectionId, transaction_id: failure.transaction_id,
    }).first();
    const held = await posting();
    const original = await f.ledger.attempts().findOne({ attempt_id: f.attempt.attempt_id });
    const { snapshot: priorSnapshot, apply: applyPrior } = failedRefundSnapshot(f, failure);
    const quote = () => db.transaction(trx => inspectAlgaPayAdjustmentSettlements(trx, f.tenant, f.invoiceId));
    await applyPrior({ ...priorSnapshot, reversals: [] });
    await applyPrior({ ...priorSnapshot, generated_at: failure.created_at });
    await applyPrior({ ...priorSnapshot, reversals: [{ ...priorSnapshot.reversals[0], external_reference: null }] });
    expect(await f.deliver(failure, 'failed')).toMatchObject({ status: 'applied' });
    expect(await posting()).toEqual(held);
    for (const recover of [retry, convert, release]) {
      expect(await recover(f)).toMatchObject({ code: 'source_unavailable' });
    }
    await expect(quote()).rejects.toThrow('Reconcile pending AlgaPay refund success evidence.');

    const identityConflict = await deliverConflictingRefund(f, failure, 'combined');
    const { snapshot, apply } = failedRefundSnapshot(f, failure);
    await apply();
    await apply();
    expect((await posting()).metadata).not.toHaveProperty('deferred_refund_success');
    const originalAttempt = () => f.ledger.attempts().findOne({ attempt_id: f.attempt.attempt_id });
    const resolved = await originalAttempt();
    expect(resolved?.outcome_evidence).toMatchObject({
      ...original!.outcome_evidence,
      snapshot_reversal_id: snapshot.reversals[0].reversal_id,
      deferred_success_resolutions: [{
        conflicting_success: held.metadata.deferred_refund_success,
        snapshot_reversal_id: snapshot.reversals[0].reversal_id,
        snapshot_generated_at: snapshot.generated_at,
      }],
    });
    expect(await db('algapay_reconciliation_discrepancies').where({
      tenant: f.tenant, discrepancy_id: identityConflict.discrepancy_id,
    }).first()).toMatchObject({
      status: 'resolved', history: [{ action: 'detected' }, { action: 'detected' }, { action: 'refund_identity_verified' }],
    });
    await expect(quote()).resolves.toHaveLength(1);
    const conversion = await convert(f);
    expect(conversion).toMatchObject({ kind: 'conversion_accepted' });
    expect(await convert(f)).toEqual(conversion);
    await runAdjustmentCreditWorker(db, f.tenant);
    expect(await deliverDeferred()).toMatchObject({ status: 'ignored' });
    expect(await f.deliver(failure, 'failed')).toMatchObject({ status: 'applied' });
    await apply();
    await runAdjustmentCreditWorker(db, f.tenant);
    expect(await originalAttempt()).toEqual(resolved);
    expect((await posting()).metadata).not.toHaveProperty('deferred_refund_success');
    expect((await f.credits()).map(row => Number(row.remaining_amount))).toEqual([10000]);
    expect(await f.payments()).toEqual([f.source]);
    expect(await f.cashCommands()).toHaveLength(1);
    expect(refundRequests).toEqual([]);
  }, 30_000);

  it('T019 requires a failure snapshot newer than the latest deferred success', async () => {
    const f = await adjustmentFixture(50000, 10000, 'refund', true);
    const failure = await failCash(f);
    const routeLess = { ...failure, request_id: null, external_reference: null };
    const deliver = (occurredAt: string, identity?: Pick<AlgaPayEventEnvelope, 'event_id' | 'sequence'>) =>
      f.deliver(routeLess, 'succeeded', undefined, false, occurredAt, identity);
    const posting = () => db('algapay_transaction_identities').where({
      tenant: f.tenant, connection_id: f.connectionId, transaction_id: failure.transaction_id,
    }).first();

    const firstEvent = { event_id: randomUUID(), sequence: ++syntheticSequence };
    expect(await deliver(failure.created_at, firstEvent)).toMatchObject({ status: 'ignored' });
    const first = (await posting()).metadata.deferred_refund_success;
    const captured = failedRefundSnapshot(f, failure);
    host.clock.advance(1_000);
    const later = host.clock.now().toISOString();
    const laterEvent = { event_id: randomUUID(), sequence: ++syntheticSequence };
    expect(await deliver(later, laterEvent)).toMatchObject({ status: 'ignored' });
    await captured.apply();
    expect(await convert(f)).toMatchObject({ code: 'source_unavailable' });
    const held = (await posting()).metadata.deferred_refund_success;
    expect(held).toMatchObject({ occurredAt: later, earlierObservations: [first] });
    await deliver(failure.created_at, firstEvent);
    await deliver(later, laterEvent);
    expect((await posting()).metadata.deferred_refund_success).toEqual(held);

    const fresh = failedRefundSnapshot(f, failure);
    await fresh.apply();
    await fresh.apply();
    await deliver(later, laterEvent);
    expect((await posting()).metadata).not.toHaveProperty('deferred_refund_success');
    expect(await f.ledger.attempts().findOne({ attempt_id: f.attempt.attempt_id })).toMatchObject({
      state: 'failed', outcome_evidence: {
        deferred_success_resolutions: [{ conflicting_success: held, snapshot_generated_at: fresh.snapshot.generated_at }],
      },
    });
    const conversion = await convert(f);
    expect(conversion).toMatchObject({ kind: 'conversion_accepted' });
    expect(await convert(f)).toEqual(conversion);
    await runAdjustmentCreditWorker(db, f.tenant);
    expect((await f.credits()).map(row => Number(row.remaining_amount))).toEqual([10000]);
    expect(await f.payments()).toEqual([f.source]);
    expect(refundRequests).toEqual([]);
  }, 30_000);

  async function expectOrdinaryLateRefund(f: AdjustmentFixture) {
    await expectBalances(f, 40000, 10000, 0);
    expect((await f.payments()).map(row => Number(row.amount)).sort((a, b) => a - b)).toEqual([-10000, 50000]);
    expect(await f.effects()).toMatchObject([{ effect_kind: 'consumed_adjustment', amount_minor: '10000' }]);
  }

  it.each(['event', 'snapshot'] as const)('T019 preserves the unreleased ordinary correction on late %s success', async path => {
    const f = await adjustmentFixture(50000, 10000, 'refund', true);
    const refund = await f.providerRefund();
    await f.ack(refund);
    expect(await f.deliver(refund, 'failed')).toMatchObject({ status: 'applied' });
    const attempt = () => f.ledger.attempts().findOne({ attempt_id: f.attempt.attempt_id });
    const failed = await attempt();
    const snapshot = () => f.engine.repairFromSnapshot(f.tenant, f.connectionId);
    const event = () => f.deliver(refund);
    if (path === 'event') {
      await db.raw("ALTER TABLE algapay_adjustment_effects ADD CONSTRAINT s16_fail_correction CHECK (effect_kind <> 'consumed_adjustment') NOT VALID");
      try {
        await expect(event()).rejects.toThrow('s16_fail_correction');
        expect(await f.payments()).toEqual([f.source]);
        expect(await f.effects()).toEqual([]);
        expect(await attempt()).toEqual(failed);
        await expectBalances(f, 50000, 0, 0);
        expect(await db('algapay_reconciliation_discrepancies').where({
          tenant: f.tenant, invoice_id: f.invoiceId,
        })).toEqual([]);
        expect(refundRequests).toHaveLength(1);
      } finally {
        await db.raw('ALTER TABLE algapay_adjustment_effects DROP CONSTRAINT s16_fail_correction');
      }
    }
    const post = path === 'event' ? event : snapshot;
    await post();
    await expectOrdinaryLateRefund(f);
    const reviews = () => db('algapay_reconciliation_discrepancies').where({
      tenant: f.tenant, dedupe_key: `refund_contradictory_success:${f.attempt.attempt_id}`,
    });
    expect(await reviews()).toMatchObject([{ status: 'open' }]);
    const effects = await f.effects();
    const reversal = await f.payments();
    const paid = await attempt();
    expect(paid).toMatchObject({ state: 'failed', outcome_evidence: {
      ...failed!.outcome_evidence, contradictory_success: {
        transaction_id: refund.transaction_id, reversal_payment_id: expect.any(String),
      },
    } });
    await closeContradictoryRefundReview(f);
    await event();
    await snapshot();
    await snapshot();
    await f.engine.dispatchOutbox(f.tenant, f.connectionId);
    await runAdjustmentCreditWorker(db, f.tenant);
    for (const recover of [retry, convert, release]) {
      expect(await recover(f)).toMatchObject({ kind: 'rejected' });
    }
    expect(await reviews()).toMatchObject([{ status: 'resolved' }]);
    expect(await f.payments()).toEqual(reversal);
    expect(await f.effects()).toEqual(effects);
    expect(await attempt()).toEqual(paid);
    expect(await f.cashCommands()).toHaveLength(1);
    expect(refundRequests).toHaveLength(1);
    const [{ state }] = await db.transaction(trx => inspectAlgaPayAdjustmentSettlements(trx, f.tenant, f.invoiceId));
    const capacity = { reversed: 10000, reserved: 0, issuedCredit: 0, remaining: 40000 };
    expect(calculateSettlementCapacity(state, 'credit')).toMatchObject({
      maximumGross: 40000, invoice: capacity, payment: capacity, allocation: capacity,
    });
  }, 30_000);

  it('T019 releases only the abandoned split cash and preserves the audit through late success', async () => {
    const f = await adjustmentFixture(50000, 10000, 'split', true);
    const failure = { ...failedRefund(f), transaction_id: '0000000000000001' };
    await f.ack(failure);
    await expect(f.deliver(failure, 'failed')).resolves.toMatchObject({ status: 'applied' });
    await runAdjustmentCreditWorker(db, f.tenant);
    const originalCredit = await f.credits();
    const before = await f.ledger.attempts().latest(f.adjustment.adjustment_id, f.leg.leg_id);
    const ids = { adjustment_id: f.adjustment.adjustment_id };
    const components = await f.ledger.componentAllocations().findMany(ids);

    const blank = await release(f, ' ');
    const unauthorized = await releaseAlgaPayAdjustmentLeg(db, f.tenant, {
      ...f.user, user_id: await createUser(db, f.tenant),
    }, { adjustmentId: ids.adjustment_id, legId: f.leg.leg_id, failedAttemptId: f.attempt.attempt_id,
      resolution: 'Finance confirmed abandonment' });
    await f.ledger.attempts().update({ attempt_id: f.attempt.attempt_id }, { outcome_evidence: null });
    const noEvidence = await release(f);
    expect(await f.payments()).toEqual([f.source]);
    await f.ledger.attempts().update({ attempt_id: f.attempt.attempt_id }, { outcome_evidence: before!.outcome_evidence });
    admission.enabled = false;
    const closed = await release(f);
    admission.enabled = true;
    expect({ blank, unauthorized, noEvidence, closed }).toMatchObject({
      blank: { code: 'invalid_input' }, unauthorized: { code: 'permission_denied' },
      noEvidence: { code: 'ineligible' }, closed: { code: 'disabled' },
    });
    await recordRecoveryEvidence(f, 'release', 'before release after refused requests', { blank, unauthorized, noEvidence, closed });

    const results = await Promise.all([release(f), release(f)]);
    expect(results[0]).toMatchObject({ kind: 'release_accepted', amount: 10000 });
    expect(results[1]).toEqual(results[0]);
    expect(await release(f, 'Different resolution')).toMatchObject({ code: 'ineligible' });
    expect(await retry(f)).toMatchObject({ code: 'ineligible' });
    expect(await convert(f)).toMatchObject({ code: 'ineligible' });
    expect(await adjustmentDetail(f)).toMatchObject({
      outcome: 'partially_complete',
      legs: expect.arrayContaining([expect.objectContaining({ legId: f.leg.leg_id, state: 'released', retry: null })]),
    });
    const released = await f.ledger.attempts().latest(f.adjustment.adjustment_id, f.leg.leg_id);
    expect(released?.outcome_evidence).toMatchObject({
      ...before!.outcome_evidence,
      release: { actor_id: f.user.user_id, released_at: expect.any(String), amount_minor: 10000,
        resolution: 'Finance confirmed abandonment after the failed refund' },
    });
    const [{ state }] = await db.transaction(trx => inspectAlgaPayAdjustmentSettlements(trx, f.tenant, f.invoiceId));
    expect(calculateSettlementCapacity(state, 'credit')).toMatchObject({
      maximumGross: 45000, invoice: { reserved: 0, issuedCredit: 5000 },
    });
    await recordRecoveryEvidence(f, 'release', 'after authorized release', results[0]);
    expect(state.priorCorrections.map(line => line.gross)).toEqual([5000]);
    expect(await f.ledger.componentAllocations().findMany(ids)).toEqual(components);
    expect(await f.credits()).toEqual(originalCredit);

    await expect(f.deliver(failure, 'succeeded', undefined, true)).rejects.toThrow('Synthetic refund transaction rollback');
    expect(await f.payments()).toEqual([f.source]);
    expect(await f.ledger.attempts().latest(f.adjustment.adjustment_id, f.leg.leg_id)).toEqual(released);
    expect(await db('algapay_reconciliation_discrepancies').where({ tenant: f.tenant })).toEqual([]);
    await expect(f.deliver(failure, 'succeeded')).resolves.toMatchObject({ status: 'applied' });
    await expect(f.deliver(failure, 'succeeded')).resolves.toMatchObject({ status: 'applied' });
    await expect(f.deliver(failure, 'failed')).resolves.toMatchObject({ status: 'applied' });
    expect((await f.payments()).map(row => Number(row.amount)).sort()).toEqual([-10000, 50000]);
    expect(await db('transactions').where({ tenant: f.tenant, invoice_id: f.invoiceId, type: 'payment_reversal' }))
      .toHaveLength(1);
    expect(await db('algapay_transaction_identities').where({
      tenant: f.tenant, connection_id: f.connectionId, transaction_id: failure.transaction_id,
    }).first()).toMatchObject({
      transaction_kind: 'refund', metadata: { prior_refund_failure: { status: 'failed', refund_id: failure.refund_id } },
    });
    expect(await f.ledger.effects().findMany(ids)).toMatchObject([{ effect_kind: 'credit_issuance' }]);
    expect(await f.credits()).toEqual(originalCredit);
    expect(await f.cashCommands()).toHaveLength(1);
    expect((await f.ledger.attempts().latest(f.adjustment.adjustment_id, f.leg.leg_id))?.outcome_evidence)
      .toMatchObject({ ...released!.outcome_evidence, contradictory_success: { transaction_id: failure.transaction_id } });
    expect(await db('algapay_reconciliation_discrepancies').where({
      tenant: f.tenant, dedupe_key: `refund_contradictory_success:${f.attempt.attempt_id}`,
    })).toMatchObject([{ status: 'open', history: [{ metadata: {
      attempt_id: f.attempt.attempt_id, failure_event_id: before!.outcome_evidence!.event_id,
      reversal_payment_id: expect.any(String),
    } }] }]);
    await recordRecoveryEvidence(f, 'release', 'late success with release audit retained');
    expect(await retry(f)).toMatchObject({ code: 'source_unavailable' });
    await expect(db.transaction(trx => inspectAlgaPayAdjustmentSettlements(trx, f.tenant, f.invoiceId))).rejects.toThrow();
  }, 30_000);

  it('T019 replays a contradictory snapshot once and holds the already queued successor', async () => {
    const f = await adjustmentFixture(50000, 10000, 'refund', true);
    const refund = await f.providerRefund();
    await f.ack(refund);
    await expect(f.deliver(refund, 'failed')).resolves.toMatchObject({ status: 'applied' });
    expect(await retry(f)).toMatchObject({ kind: 'retry_accepted', attemptNumber: 2 });

    await f.engine.repairFromSnapshot(f.tenant, f.connectionId);
    await f.engine.repairFromSnapshot(f.tenant, f.connectionId);
    expect(await f.payments()).toHaveLength(2);
    expect(await f.effects()).toMatchObject([{ effect_kind: 'consumed_adjustment', amount_minor: '10000' }]);
    expect(await f.deliver(refund)).toMatchObject({ status: 'applied' });
    const [item] = await db('algapay_reconciliation_discrepancies').where({
      tenant: f.tenant, dedupe_key: `refund_contradictory_success:${f.attempt.attempt_id}`,
    });
    expect(item).toMatchObject({ status: 'open', history: [{ metadata: {
      snapshot_reversal_id: expect.any(String),
    } }] });
    await f.engine.dispatchOutbox(f.tenant, f.connectionId);
    const successor = await f.ledger.attempts().latest(f.adjustment.adjustment_id, f.leg.leg_id);
    expect(await f.cashCommands().where({ command_id: successor!.command_id }).first())
      .toMatchObject({ status: 'failed', last_error_code: 'refund_entitlement_already_paid', attempt_count: 0 });
    expect(await f.cashCommands()).toHaveLength(2);
    expect(await f.payments()).toHaveLength(2);
  }, 30_000);

  function closeContradictoryRefundReview(f: AdjustmentFixture, attemptId = f.attempt.attempt_id) {
    return closeRefundReview(f, `refund_contradictory_success:${attemptId}`);
  }

  async function closeRefundReview(f: AdjustmentFixture, dedupeKey: string) {
    const result = await db.transaction(trx => resolveReconciliationDiscrepancyByDedupeKeyInTx(
      trx, f.tenant, f.connectionId, dedupeKey,
      { action: 'staff_resolved', actorId: f.user.user_id, note: 'Reviewed the reversal' },
      host.clock.now(),
    ));
    expect(result).toMatchObject({ status: 'resolved', resolved_by: f.user.user_id });
  }

  async function expectPaidEntitlementCapacity(f: AdjustmentFixture) {
    const [{ state }] = await db.transaction(trx => inspectAlgaPayAdjustmentSettlements(trx, f.tenant, f.invoiceId));
    const capacity = calculateSettlementCapacity(state, 'credit');
    const expected = { original: 50000, reversed: 10000, issuedCredit: 5000, reserved: 0, remaining: 35000 };
    expect(capacity).toMatchObject({
      payment: expected, allocation: expected, invoice: expected, maximumGross: 35000,
    });
    expect(state.priorCorrections.map(line => line.gross)).toEqual([15000]);
    expect(getInvoiceAdjustmentLineLimits(state.lines, state.priorCorrections, state.source.currency))
      .toMatchObject({ kind: 'limits', lines: [{ gross: 35000 }] });
    expect(await db('algapay_reconciliation_discrepancies').where({
      tenant: f.tenant, invoice_id: f.invoiceId,
      dedupe_key: `refund_contradictory_success:${f.attempt.attempt_id}`,
    })).toMatchObject([{ status: 'resolved', history: [{ action: 'detected' }, { action: 'staff_resolved' }] }]);
    expect(state.netPaid).toBe(40000);
    expect(state.creditApplied).toBe(10000);
    expect(state.availableFutureCredit).toBe(5000);
    expect(computeBalanceDue({
      totalAmount: state.invoiceGross, totalPaid: state.netPaid, creditApplied: state.creditApplied,
    })).toBe(0);
  }

  const refundIdentityMismatches = ['allocation', 'transaction', 'combined', 'settlement', 'transaction-and-amount', 'transaction-and-currency'] as const;
  type RefundIdentityMismatch = typeof refundIdentityMismatches[number];
  const snapshotAmountMismatch = { mismatch: 'transaction-and-amount', path: 'snapshot' } as const;
  const snapshotCurrencyMismatch = { mismatch: 'transaction-and-currency', path: 'snapshot' } as const;
  const routeLessAmountMismatch = { mismatch: 'transaction-and-amount', path: 'route-less event' } as const;
  const refundIdentityCases = [
    ...refundIdentityMismatches.map(mismatch => ({ mismatch, path: 'event' as const })),
    snapshotAmountMismatch,
    snapshotCurrencyMismatch,
    routeLessAmountMismatch,
  ];

  async function deliverConflictingRefund(
    f: AdjustmentFixture, refund: Refund, mismatch: RefundIdentityMismatch = 'allocation',
    { conflictingId, conflictingAllocationId, path = 'event' }: {
      conflictingId?: string; conflictingAllocationId?: string; path?: typeof refundIdentityCases[number]['path'];
    } = {},
  ) {
    const changedIdentity = {
      allocation: { allocation_id: 'conflicting_refund_allocation' },
      transaction: { transaction_id: conflictingId ?? 'conflicting_refund_transaction' },
      combined: {
        transaction_id: conflictingId ?? 'conflicting_refund_transaction',
        allocation_id: conflictingAllocationId ?? 'conflicting_refund_allocation',
      },
      'transaction-and-amount': {
        transaction_id: conflictingId ?? '0000000000000009',
        amount: refund.amount + 100,
      },
      'transaction-and-currency': {
        transaction_id: conflictingId ?? 'conflicting_refund_transaction',
        currency: 'CAD',
      },
      settlement: { original_transaction_id: conflictingId ?? 'mismatched_original_settlement' },
    }[mismatch];
    const conflicting = { ...refund, ...changedIdentity };
    if (path === 'snapshot') {
      const { snapshot, apply } = failedRefundSnapshot(f, conflicting);
      const report = vi.fn();
      await apply({ ...snapshot, reversals: [{ ...snapshot.reversals[0], status: 'succeeded' }] }, report);
      expect.soft(report).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        code: 'identity', entityType: 'delegation', entityRef: refund.transaction_id,
      }));
    } else {
      const envelope = path === 'route-less event'
        ? { ...conflicting, request_id: null, external_reference: null }
        : conflicting;
      expect(await f.deliver(envelope)).toMatchObject({
        status: 'quarantined', discrepancyCode: 'refund_identity_conflict',
      });
    }
    const discrepancy = await db('algapay_reconciliation_discrepancies').where({
      tenant: f.tenant, connection_id: f.connectionId, conflict_kind: 'identity',
    }).whereIn('transaction_id', [refund.transaction_id, conflicting.transaction_id]).first();
    expect.soft(discrepancy).toMatchObject({
      status: 'open', conflict_kind: 'identity', transaction_id: refund.transaction_id,
      original_transaction_id: refund.original_transaction_id, allocation_id: refund.allocation_id,
      ...(mismatch === 'transaction-and-currency' ? { expected_currency: refund.currency, actual_currency: conflicting.currency } : {}),
      history: expect.arrayContaining([expect.objectContaining({ metadata: expect.objectContaining({
        ...(path !== 'snapshot' ? { event_id: expect.any(String) } : {}),
        bound_to_failed_refund: true,
        observed_transaction_id: /^\d{13,19}$/.test(conflicting.transaction_id) ? '[REDACTED]' : conflicting.transaction_id,
        observed_allocation_id: conflicting.allocation_id,
        observed_original_transaction_id: conflicting.original_transaction_id,
        ...(mismatch === 'transaction-and-amount' ? { observed_amount_minor: conflicting.amount } : {}),
        ...(mismatch === 'transaction-and-currency' ? { observed_currency: conflicting.currency } : {}),
      }) })]),
    });
    expect(await f.payments()).toEqual([f.source]);
    expect(await f.effects()).toEqual([]);
    return discrepancy;
  }

  const numericRefundTransactionId = '0000000000000001';

  it.each(refundIdentityCases)('T019 $path identity conflict holds an unsent cash retry ($mismatch mismatch)', async ({ mismatch, path }) => {
    const f = await adjustmentFixture(50000, 10000, 'split', true);
    const refund = { ...await f.providerRefund(), transaction_id: numericRefundTransactionId };
    await f.ack(refund);
    await expect(f.deliver(refund, 'failed')).resolves.toMatchObject({ status: 'applied' });
    await runAdjustmentCreditWorker(db, f.tenant);
    expect(await retry(f)).toMatchObject({ kind: 'retry_accepted', attemptNumber: 2 });
    await recordRecoveryEvidence(f, `identity cash ${path} ${mismatch}`, 'queued before conflict');
    await deliverConflictingRefund(f, refund, mismatch, { path });
    await recordRecoveryEvidence(f, `identity cash ${path} ${mismatch}`, 'quarantined before dispatch');
    const refused = { retry: await retry(f), convert: await convert(f), release: await release(f) };
    expect.soft(refused).toMatchObject({
      retry: { code: 'source_unavailable' }, convert: { code: 'source_unavailable' }, release: { code: 'source_unavailable' },
    });
    const successor = await f.ledger.attempts().latest(f.adjustment.adjustment_id, f.leg.leg_id);
    const command = () => f.cashCommands().where({ command_id: successor!.command_id }).first();
    const connection = () => db('algapay_connections').where({ tenant: f.tenant, connection_id: f.connectionId });
    const { status } = await connection().first('status');
    await connection().update({ status: 'disconnected' });
    expect((await f.engine.dispatchOutbox(f.tenant, f.connectionId)).succeeded).toBe(0);
    await recordRecoveryEvidence(f, `identity cash ${path} ${mismatch}`, 'disconnected');
    await connection().update({ status });
    const registry = createAlgaPaySyncHandlerRegistry();
    registerAlgaPayMoneyPostingHandlers(registry);
    registerAlgaPayRefundHandlers(registry);
    const restarted = makeMoneyEngine({ registry });
    const dispatch = await restarted.dispatchOutbox(f.tenant, f.connectionId);
    await recordRecoveryEvidence(f, `identity cash ${path} ${mismatch}`, 'after reconnect and restarted dispatch', { dispatch, refused });
    expect.soft(refundRequests.map(request => request.key)).toEqual([f.leg.leg_id]);
    expect(dispatch).toMatchObject({ succeeded: 0, deferred: 1 });
    expect(await command()).toMatchObject({ status: 'pending', attempt_count: 0, last_error_code: 'refund_reconciliation_required' });
    expect(await f.ledger.attempts().latest(f.adjustment.adjustment_id, f.leg.leg_id)).toEqual(successor);
    expect(await f.ledger.legs().findOne({ leg_id: f.leg.leg_id })).toMatchObject({ state: 'reserved', reserved_minor: '10000' });
    expect(await f.payments()).toEqual([f.source]);
    expect((await f.credits()).map(row => Number(row.remaining_amount))).toEqual([5000]);

    expect(await f.deliver(refund)).toMatchObject({ status: 'applied' });
    expect(await f.deliver(refund)).toMatchObject({ status: 'applied' });
    expect(await f.payments()).toHaveLength(2);
    expect(await f.effects()).toMatchObject([{ effect_kind: 'consumed_adjustment', amount_minor: '10000' }]);
    await recordRecoveryEvidence(f, `identity cash ${path} ${mismatch}`, 'after matched success and duplicate evidence');
    await closeContradictoryRefundReview(f);
    await restarted.dispatchOutbox(f.tenant, f.connectionId);
    expect(await command()).toMatchObject({
      status: 'failed', attempt_count: 0, last_error_code: 'refund_entitlement_already_paid',
    });
    expect(refundRequests.map(request => request.key)).toEqual([f.leg.leg_id]);
    await expectPaidEntitlementCapacity(f);
    await recordRecoveryEvidence(f, `identity cash ${path} ${mismatch}`, 'after review closure and repeated dispatch');
  }, 30_000);

  it.each([
    ...refundIdentityCases.map(testCase => ({ ...testCase, lease: 'active' as const })),
    { mismatch: 'combined' as const, path: 'event' as const, lease: 'expired' as const },
    { ...snapshotAmountMismatch, lease: 'expired' as const },
    { mismatch: 'transaction-and-currency' as const, path: 'event' as const, lease: 'expired' as const },
    { ...snapshotCurrencyMismatch, lease: 'expired' as const },
    { ...routeLessAmountMismatch, lease: 'expired' as const },
  ])('T019 $path identity conflict holds replacement credit ($mismatch mismatch, $lease lease)', async ({ mismatch, path, lease }) => {
    const f = await adjustmentFixture(50000, 10000, 'split', true);
    const refund = { ...await f.providerRefund(), transaction_id: numericRefundTransactionId };
    await f.ack(refund);
    await expect(f.deliver(refund, 'failed')).resolves.toMatchObject({ status: 'applied' });
    const independentClaim = await claimAdjustmentCreditWork(db, f.tenant);
    expect(independentClaim).toMatchObject({ legId: f.creditLeg!.leg_id });
    const converted = await convert(f);
    expect(converted).toMatchObject({ kind: 'conversion_accepted' });
    if (converted.kind !== 'conversion_accepted') throw new Error(JSON.stringify(converted));
    const claim = await claimAdjustmentCreditWork(db, f.tenant);
    expect(claim).toMatchObject({ legId: converted.replacementLegId, attemptId: converted.attemptId });
    await recordRecoveryEvidence(f, `identity credit ${path} ${mismatch}`, 'leased before conflict');
    await deliverConflictingRefund(f, refund, mismatch, { path });
    await recordRecoveryEvidence(f, `identity credit ${path} ${mismatch}`, 'quarantined before issuance');
    const replacement = { attempt_id: converted.attemptId };
    if (lease === 'expired') {
      await f.ledger.attempts().update(replacement, { lease_expires_at: new Date(0) });
      expect(await claimAdjustmentCreditWork(db, f.tenant)).toBeUndefined();
    }
    const fulfillment = await fulfillAdjustmentCreditWork(db, claim!);
    if (mismatch === 'transaction-and-amount' || mismatch === 'transaction-and-currency') {
      const refused = { retry: await retry(f), convert: await convert(f), release: await release(f) };
      expect.soft(refused).toMatchObject({
        retry: { code: 'source_unavailable' }, convert: { code: 'source_unavailable' }, release: { code: 'source_unavailable' },
      });
    }
    await recordRecoveryEvidence(f, `identity credit ${path} ${mismatch}`, 'after leased issuance check', fulfillment);
    expect.soft(fulfillment).toBe('unowned');
    expect(await f.credits()).toEqual([]);
    expect(await fulfillAdjustmentCreditWork(db, independentClaim!)).toBe('succeeded');
    const independentCredit = await f.credits();
    expect(independentCredit.map(row => Number(row.remaining_amount))).toEqual([5000]);

    if (lease === 'active') await f.ledger.attempts().update(replacement, { lease_expires_at: new Date(0) });
    const expired = await f.ledger.attempts().findOne(replacement);
    expect(await claimAdjustmentCreditWork(db, f.tenant)).toBeUndefined();
    await runAdjustmentCreditWorker(db, f.tenant);
    expect(await f.ledger.attempts().findOne(replacement)).toEqual(expired);
    expect(await f.ledger.legs().findOne({ leg_id: converted.replacementLegId })).toMatchObject({
      state: 'processing', reserved_minor: '10000',
    });
    expect(await f.credits()).toEqual(independentCredit);
    expect(await f.payments()).toEqual([f.source]);
    await recordRecoveryEvidence(f, `identity credit ${path} ${mismatch}`, 'after expiry and worker restart', fulfillment);

    expect(await f.deliver(refund)).toMatchObject({ status: 'applied' });
    await closeContradictoryRefundReview(f);
    expect(await f.deliver(refund)).toMatchObject({ status: 'applied' });
    expect(await claimAdjustmentCreditWork(db, f.tenant)).toBeUndefined();
    expect(await f.ledger.attempts().findOne(replacement)).toEqual(expired);
    expect(await f.credits()).toEqual(independentCredit);
    expect(await f.cashCommands()).toHaveLength(1);
    expect(refundRequests.map(request => request.key)).toEqual([f.leg.leg_id]);
    await expectPaidEntitlementCapacity(f);
    await recordRecoveryEvidence(f, `identity credit ${path} ${mismatch}`, 'after matched success, closure and replay');
  }, 30_000);

  function failedRefundSnapshot(f: AdjustmentFixture, failure: Refund) {
    // Supply an explicit failed reversal in the authoritative snapshot shape.
    // The emulator's normal refund creation path only produces success.
    const snapshot = {
      snapshot_id: 'confirmed_failure_snapshot', generated_at: new Date(host.clock.now().getTime() + 1).toISOString(),
      high_water_cursor: 'failure_cursor', high_water_sequence: syntheticSequence, open_payment_requests: [], transactions: [],
      page_count: 1,
      reversals: [{
        kind: 'refund' as const, reversal_id: `reversal_${failure.refund_id}`, transaction_id: failure.transaction_id,
        allocation_id: failure.allocation_id, original_transaction_id: failure.original_transaction_id,
        payment_id: failure.payment_id, request_id: f.requestId, external_reference: f.invoiceId,
        amount: failure.amount, currency: failure.currency, reason: failure.reason, status: 'failed',
        occurred_at: failure.created_at,
      }],
    };
    const apply = (
      snapshotEvidence: Parameters<typeof reconcileMoneyFromSnapshot>[0]['snapshot'] = snapshot,
      recordDiscrepancy: Parameters<typeof reconcileMoneyFromSnapshot>[0]['recordDiscrepancy'] = item => {
        throw new Error(item.detail);
      },
      clock = () => host.clock.now(),
    ) => syncStore.connectionTransaction(f.tenant, f.connectionId, tx => reconcileMoneyFromSnapshot({
      tenant: f.tenant, connectionId: f.connectionId, tx, snapshot: snapshotEvidence, clock,
      recordDiscrepancy,
    }));
    return { snapshot, apply };
  }

  it.each([
    { successFirst: true, work: 'cash' },
    { successFirst: false, work: 'cash' },
    { successFirst: true, work: 'credit' },
    { successFirst: false, work: 'credit' },
  ] as const)('T019 contradictory snapshot holds $work (success first: $successFirst)', async ({ successFirst, work }) => {
    const f = await adjustmentFixture(50000, 10000, 'split', true);
    const failure = failedRefund(f);
    await f.ack(failure);
    expect(await f.deliver(failure, 'failed')).toMatchObject({ status: 'applied' });

    await runAdjustmentCreditWorker(db, f.tenant);
    const retainedCredit = await f.credits();
    expect(retainedCredit.map(row => Number(row.remaining_amount))).toEqual([5000]);
    const converted = work === 'credit' ? await convert(f) : null;
    if (work === 'cash') expect(await retry(f)).toMatchObject({ kind: 'retry_accepted' });
    const claim = converted ? await claimAdjustmentCreditWork(db, f.tenant) : undefined;
    if (converted) {
      expect(converted).toMatchObject({ kind: 'conversion_accepted' });
      expect(claim).toBeDefined();
    }
    const { snapshot, apply } = failedRefundSnapshot(f, failure);
    const [failed] = snapshot.reversals;
    const success = { ...failed, allocation_id: 'conflicting_allocation', status: 'succeeded' };
    const detectedAt = new Date(Date.parse(snapshot.generated_at) - 1);
    const independent = await adjustmentFixture(50000, 10000, 'refund', { submit: true, scope: f });
    const independentFailure = {
      ...failedRefund(independent), refund_id: 'independent_refund',
      transaction_id: 'independent_transaction', allocation_id: 'independent_allocation',
    };
    await independent.ack(independentFailure);
    expect(await independent.deliver(independentFailure, 'failed')).toMatchObject({ status: 'applied' });
    const independentReview = await deliverConflictingRefund(independent, independentFailure, 'transaction');
    const independentRow = failedRefundSnapshot(independent, independentFailure).snapshot.reversals[0];
    const mixed = { ...snapshot, high_water_sequence: syntheticSequence,
      reversals: [...(successFirst ? [success, failed] : [failed, success]), independentRow] };
    const reconciliationTime = new Date(Math.max(detectedAt.getTime(), host.clock.now().getTime()));
    mixed.generated_at = new Date(reconciliationTime.getTime() + 1).toISOString();
    const reviews = () => db('algapay_reconciliation_discrepancies').where({
      tenant: f.tenant, connection_id: f.connectionId,
      transaction_id: failure.transaction_id, original_transaction_id: failure.original_transaction_id,
    });
    for (let delivery = 0; delivery < 2; delivery++) {
      await apply(mixed, vi.fn(), () => reconciliationTime);
      await recordRecoveryEvidence(f, 'contradictory snapshot', `delivery ${delivery + 1}`, { successFirst, work });
      expect.soft(await reviews()).toMatchObject([{ status: 'open', history: [{ action: 'detected' }] }]);
      for (const recover of [retry, convert, release]) {
        expect.soft(await recover(f)).toMatchObject({ code: 'source_unavailable' });
      }
    }
    expect(await db('algapay_reconciliation_discrepancies').where({
      tenant: f.tenant, discrepancy_id: independentReview.discrepancy_id,
    }).first()).toMatchObject({ status: 'resolved' });
    const registry = createAlgaPaySyncHandlerRegistry();
    registerAlgaPayMoneyPostingHandlers(registry);
    registerAlgaPayRefundHandlers(registry);
    await makeMoneyEngine({ registry }).dispatchOutbox(f.tenant, f.connectionId);
    expect.soft(refundRequests).toHaveLength(0);
    if (claim && converted?.kind === 'conversion_accepted') {
      expect.soft(await fulfillAdjustmentCreditWork(db, claim)).toBe('unowned');
      await f.ledger.attempts().update({ attempt_id: converted.attemptId }, { lease_expires_at: new Date(0) });
      expect.soft(await claimAdjustmentCreditWork(db, f.tenant)).toBeUndefined();
    }
    expect.soft(await f.ledger.legs().findOne({ leg_id: claim?.legId ?? f.leg.leg_id }))
      .toMatchObject({ reserved_minor: '10000' });
    expect.soft(await f.payments()).toEqual([f.source]);
    expect.soft(await f.effects()).toEqual([]);
    expect.soft(await f.credits()).toEqual(retainedCredit);

    const later = { ...snapshot, snapshot_id: 'later_failure_snapshot',
      high_water_sequence: mixed.high_water_sequence,
      generated_at: new Date(Date.parse(mixed.generated_at) + 1000).toISOString() };
    await apply(later);
    expect(await reviews()).toMatchObject([{ status: 'resolved' }]);
    await apply(mixed, vi.fn(), () => reconciliationTime);
    expect.soft(await reviews()).toMatchObject([{ status: 'resolved' }]);
    if (converted) {
      await runAdjustmentCreditWorker(db, f.tenant);
      expect((await f.credits()).map(row => Number(row.remaining_amount)).sort((a, b) => a - b)).toEqual([5000, 10000]);
    } else {
      expect(await f.deliver(failure)).toMatchObject({ status: 'applied' });
      expect(await f.deliver(failure)).toMatchObject({ status: 'applied' });
      expect(await f.payments()).toHaveLength(2);
      expect(await f.effects()).toMatchObject([{ effect_kind: 'consumed_adjustment', amount_minor: '10000' }]);
    }
    expect(refundRequests).toHaveLength(0);
  }, 30_000);

  it.each(['cash', 'credit'] as const)('T019 later conflicting evidence reopens finance review and holds %s', async work => {
    const f = await adjustmentFixture(50000, 10000, 'split', true);
    const failure = failedRefund(f);
    await f.ack(failure);
    expect(await f.deliver(failure, 'failed')).toMatchObject({ status: 'applied' });
    const first = await deliverConflictingRefund(f, failure, 'transaction');
    await failedRefundSnapshot(f, failure).apply();
    const reviews = () => db('algapay_reconciliation_discrepancies').where({
      tenant: f.tenant, connection_id: f.connectionId,
      transaction_id: failure.transaction_id, original_transaction_id: failure.original_transaction_id,
    });
    const [resolved] = await reviews();
    expect(resolved).toMatchObject({ status: 'resolved', resolved_at: expect.any(Date) });

    await runAdjustmentCreditWorker(db, f.tenant);
    const retainedCredit = await f.credits();
    expect(retainedCredit.map(row => Number(row.remaining_amount))).toEqual([5000]);
    const converted = work === 'credit' ? await convert(f) : null;
    if (work === 'cash') expect(await retry(f)).toMatchObject({ kind: 'retry_accepted' });
    const claim = converted ? await claimAdjustmentCreditWork(db, f.tenant) : undefined;
    if (converted) expect(claim).toBeDefined();

    const { snapshot, apply } = failedRefundSnapshot(f, failure);
    const later = {
      ...snapshot, snapshot_id: 'recurring_conflict_snapshot',
      generated_at: new Date(Date.parse(snapshot.generated_at) + 1000).toISOString(),
      reversals: [{ ...snapshot.reversals[0],
        transaction_id: 'later_conflicting_transaction', status: 'succeeded' }],
    };
    await apply(later, vi.fn());
    await apply(later, vi.fn());
    await apply(snapshot);
    await recordRecoveryEvidence(f, 'recurring identity conflict', 'after new detection and replay', work);
    expect.soft(await reviews()).toMatchObject([{
      discrepancy_id: first.discrepancy_id, status: 'open', resolved_at: null, resolved_by: null,
      history: [...resolved.history, expect.objectContaining({
        action: 'detected', metadata: expect.objectContaining({ observed_transaction_id: 'later_conflicting_transaction' }),
      })],
    }]);
    for (const recover of [retry, convert, release]) {
      expect(await recover(f)).toMatchObject({ code: 'source_unavailable' });
    }
    await f.engine.dispatchOutbox(f.tenant, f.connectionId);
    if (claim) expect(await fulfillAdjustmentCreditWork(db, claim)).toBe('unowned');
    expect(refundRequests).toHaveLength(0);
    expect(await f.payments()).toEqual([f.source]);
    expect(await f.effects()).toEqual([]);
    expect(await f.credits()).toEqual(retainedCredit);

    await apply({ ...snapshot, snapshot_id: 'recurring_conflict_resolution',
      generated_at: new Date(Date.parse(later.generated_at) + 1000).toISOString() });
    await apply(later, vi.fn());
    await apply({ ...later, snapshot_id: 'new_snapshot_same_reversal',
      generated_at: new Date(Date.parse(later.generated_at) + 2000).toISOString() }, vi.fn());
    expect(await reviews()).toMatchObject([{ status: 'resolved', history: [
      { action: 'detected' }, { action: 'refund_identity_verified' },
      { action: 'detected' }, { action: 'refund_identity_verified' },
    ] }]);
  }, 30_000);

  it.each([
    { recurrence: 'event', work: 'cash' },
    { recurrence: 'event', work: 'credit' },
    { recurrence: 'newer mixed snapshot', work: 'cash' },
    { recurrence: 'newer mixed snapshot', work: 'credit' },
  ] as const)('T019 preserves a reopened hold after $recurrence for $work', async ({ recurrence, work }) => {
    const f = await adjustmentFixture(50000, 10000, 'split', true);
    const failure = failedRefund(f);
    await f.ack(failure);
    expect(await f.deliver(failure, 'failed')).toMatchObject({ status: 'applied' });
    await runAdjustmentCreditWorker(db, f.tenant);
    const retainedCredit = await f.credits();
    expect(retainedCredit.map(row => Number(row.remaining_amount))).toEqual([5000]);

    const { snapshot, apply } = failedRefundSnapshot(f, failure);
    const [failed] = snapshot.reversals;
    const success = { ...failed, allocation_id: 'conflicting_allocation', status: 'succeeded' };
    const now = host.clock.now().getTime();
    const mixed = { ...snapshot, snapshot_id: 'first_mixed', generated_at: new Date(now + 60_000).toISOString(),
      reversals: [success, failed] };
    const resolvedBy = {
      ...snapshot, snapshot_id: 'first_resolution', generated_at: new Date(now + 61_000).toISOString(),
      // The event may reach the inbox after a snapshot at its sequence has been applied.
      high_water_sequence: snapshot.high_water_sequence + 1,
    };
    await apply(mixed, vi.fn());
    await apply(resolvedBy);
    const reviews = () => db('algapay_reconciliation_discrepancies').where({
      tenant: f.tenant, connection_id: f.connectionId, transaction_id: failure.transaction_id,
      original_transaction_id: failure.original_transaction_id,
    });
    const [resolved] = await reviews();
    expect(resolved).toMatchObject({ status: 'resolved' });
    await apply(mixed, vi.fn());
    expect(await reviews()).toEqual([resolved]);

    const converted = work === 'credit' ? await convert(f) : null;
    if (work === 'cash') expect(await retry(f)).toMatchObject({ kind: 'retry_accepted' });
    const claim = converted ? await claimAdjustmentCreditWork(db, f.tenant) : undefined;
    if (converted) {
      expect(converted).toMatchObject({ kind: 'conversion_accepted' });
      expect(claim).toBeDefined();
    }

    const renewed = {
      ...mixed, snapshot_id: 'renewed_mixed', high_water_cursor: 'renewed_cursor',
      high_water_sequence: resolvedBy.high_water_sequence + 1,
      generated_at: work === 'cash' ? resolvedBy.generated_at : new Date(now + 62_000).toISOString(),
      reversals: [failed, success],
    };
    if (recurrence === 'event') {
      expect(await f.deliver({ ...failure, transaction_id: 'distinct_later_success' }))
        .toMatchObject({ status: 'quarantined', discrepancyCode: 'refund_identity_conflict' });
    } else {
      await apply(renewed, vi.fn());
    }
    const [reopened] = await reviews();
    expect.soft(reopened).toMatchObject({
      discrepancy_id: resolved.discrepancy_id, status: 'open', resolved_at: null,
      history: [...resolved.history, expect.objectContaining({ action: 'detected' })],
    });

    await apply(resolvedBy);
    // A clock lead cannot make a snapshot that excludes the renewed evidence authoritative.
    await apply({ ...resolvedBy, snapshot_id: 'new_clock_old_watermark',
      high_water_sequence: snapshot.high_water_sequence, generated_at: new Date(now + 63_000).toISOString() });
    if (recurrence !== 'event') await apply(renewed, vi.fn());
    expect.soft(await reviews()).toEqual([reopened]);
    for (const recover of [retry, convert, release]) {
      expect.soft(await recover(f)).toMatchObject({ code: 'source_unavailable' });
    }
    const registry = createAlgaPaySyncHandlerRegistry();
    registerAlgaPayMoneyPostingHandlers(registry);
    registerAlgaPayRefundHandlers(registry);
    const restarted = makeMoneyEngine({ registry });
    const blockedDispatch = await restarted.dispatchOutbox(f.tenant, f.connectionId);
    if (work === 'cash') expect.soft(blockedDispatch).toMatchObject({ deferred: 1, succeeded: 0 });
    expect.soft(refundRequests).toHaveLength(0);
    if (claim && converted?.kind === 'conversion_accepted') {
      expect.soft(await fulfillAdjustmentCreditWork(db, claim)).toBe('unowned');
      await f.ledger.attempts().update({ attempt_id: converted.attemptId }, { lease_expires_at: new Date(0) });
      expect.soft(await claimAdjustmentCreditWork(db, f.tenant)).toBeUndefined();
    }
    expect.soft(await f.payments()).toEqual([f.source]);
    expect.soft(await f.effects()).toEqual([]);
    expect.soft(await f.credits()).toEqual(retainedCredit);
    await recordRecoveryEvidence(f, 'reopened snapshot hold', 'after stale replay and compensation checks', { recurrence, work });

    const fresh = {
      ...resolvedBy, snapshot_id: 'second_resolution', high_water_cursor: renewed.high_water_cursor,
      high_water_sequence: renewed.high_water_sequence, generated_at: new Date(now + 64_000).toISOString(),
    };
    await apply(fresh);
    const [recovered] = await reviews();
    expect(recovered).toMatchObject({
      discrepancy_id: resolved.discrepancy_id, status: 'resolved',
      history: [...reopened.history, expect.objectContaining({ action: 'refund_identity_verified' })],
    });
    await apply(fresh);
    if (recurrence !== 'event') await apply(renewed, vi.fn());
    expect(await reviews()).toEqual([recovered]);
    if (converted) {
      await runAdjustmentCreditWorker(db, f.tenant);
      expect((await f.credits()).map(row => Number(row.remaining_amount)).sort((a, b) => a - b)).toEqual([5000, 10000]);
      expect(refundRequests).toHaveLength(0);
    } else {
      host.clock.advance(1_000);
      expect(await restarted.dispatchOutbox(f.tenant, f.connectionId)).toMatchObject({ succeeded: 1 });
      expect(refundRequests).toHaveLength(1);
      expect(await f.payments()).toEqual([f.source]);
    }
    await recordRecoveryEvidence(f, 'reopened snapshot hold', 'after fresh matched failure and recovery', { recurrence, work });
  }, 30_000);

  it.each(['cash', 'credit'] as const)('T019 stale snapshots cannot release route-less success for %s', async work => {
    const f = await adjustmentFixture(50000, 10000, 'split', true);
    const failure = await failCash(f);
    await runAdjustmentCreditWorker(db, f.tenant);
    const retainedCredit = await f.credits();
    const review = await deliverConflictingRefund(f, failure, 'transaction-and-currency');
    const { snapshot, apply } = failedRefundSnapshot(f, failure);
    const oldTime = host.clock.now().getTime() + 60_000;
    const old = { ...snapshot, generated_at: new Date(oldTime).toISOString() };
    await apply(old);
    const resolvedReview = await db('algapay_reconciliation_discrepancies').where({
      tenant: f.tenant, discrepancy_id: review.discrepancy_id,
    }).first();
    expect(resolvedReview).toMatchObject({ status: 'resolved' });
    const converted = work === 'credit' ? await convert(f) : null;
    if (work === 'cash') expect(await retry(f)).toMatchObject({ kind: 'retry_accepted' });
    const claim = converted ? await claimAdjustmentCreditWork(db, f.tenant) : undefined;
    if (converted) {
      expect(converted).toMatchObject({ kind: 'conversion_accepted' });
      expect(claim).toBeDefined();
    }

    const posting = () => db('algapay_transaction_identities').where({
      tenant: f.tenant, connection_id: f.connectionId, transaction_id: failure.transaction_id,
    }).first();
    const attempt = () => f.ledger.attempts().findOne({ attempt_id: f.attempt.attempt_id });
    const routeLess = { ...failure, request_id: null, external_reference: null };
    const occurredAt = host.clock.now().toISOString();
    const deliver = (identity: Pick<AlgaPayEventEnvelope, 'event_id' | 'sequence'>) =>
      f.deliver(routeLess, 'succeeded', undefined, false, occurredAt, identity);
    const first = { event_id: randomUUID(), sequence: ++syntheticSequence };
    expect(await deliver(first)).toMatchObject({ status: 'ignored' });
    const held = await posting();
    const before = await attempt();
    expect(first.sequence).toBeGreaterThan(old.high_water_sequence);
    expect(held.metadata.deferred_refund_success).toBeDefined();
    const reviews = () => db('algapay_reconciliation_discrepancies').where({
      tenant: f.tenant, connection_id: f.connectionId, original_transaction_id: failure.original_transaction_id,
    });
    expect(await reviews().where({ status: 'open' })).toMatchObject([{
      discrepancy_id: review.discrepancy_id, transaction_id: failure.transaction_id,
    }]);
    await db.transaction(trx => resolveReconciliationDiscrepancyByDedupeKeyInTx(
      trx, f.tenant, f.connectionId, review.dedupe_key,
      { action: 'staff_resolved', actorId: f.user.user_id, note: 'Acknowledged without financial resolution' },
      host.clock.now(),
    ));
    expect(await release(f)).toMatchObject({ code: 'source_unavailable' });
    await apply(old);
    await apply({ ...old, snapshot_id: 'stale_watermark_later_clock', generated_at: new Date(oldTime + 500).toISOString() });
    expect.soft(await posting()).toEqual(held);
    expect.soft(await attempt()).toEqual(before);

    const registry = createAlgaPaySyncHandlerRegistry();
    registerAlgaPayMoneyPostingHandlers(registry);
    registerAlgaPayRefundHandlers(registry);
    const restarted = makeMoneyEngine({ registry });
    const assertBlocked = async () => {
      const dispatch = await restarted.dispatchOutbox(f.tenant, f.connectionId);
      if (work === 'cash') expect.soft(dispatch).toMatchObject({ deferred: 1, succeeded: 0 });
      if (claim) expect.soft(await fulfillAdjustmentCreditWork(db, claim)).toBe('unowned');
      expect.soft(refundRequests).toHaveLength(0);
      expect.soft(await f.credits()).toEqual(retainedCredit);
      expect.soft(await f.payments()).toEqual([f.source]);
      expect.soft(await f.effects()).toEqual([]);
    };
    await assertBlocked();
    await recordRecoveryEvidence(f, 'route-less watermark', 'after replaying stale failure', { work });

    const firstFresh = { ...old, snapshot_id: 'first_fresh', high_water_sequence: first.sequence,
      generated_at: new Date(oldTime + 1000).toISOString() };
    await apply(firstFresh);
    expect((await posting()).metadata).not.toHaveProperty('deferred_refund_success');
    const firstResolution = await attempt();
    await deliver(first);
    await apply(firstFresh);
    expect((await posting()).metadata).not.toHaveProperty('deferred_refund_success');
    expect(await attempt()).toEqual(firstResolution);

    // Renew the claim at the same reversal time, through each authoritative source.
    const second = { event_id: randomUUID(), sequence: ++syntheticSequence };
    const secondSnapshot = {
      ...old, snapshot_id: 'new_route_less_success', high_water_sequence: second.sequence,
      generated_at: new Date(oldTime + 1100).toISOString(),
      reversals: [{
        ...snapshot.reversals[0], status: 'succeeded',
        request_id: null, external_reference: null, occurred_at: occurredAt,
      }],
    };
    const deliverSecond = async () => {
      if (work === 'cash') expect(await deliver(second)).toMatchObject({ status: 'ignored' });
      else await apply(secondSnapshot);
    };
    await deliverSecond();
    const renewed = await posting();
    expect.soft(renewed.metadata.deferred_refund_success).toMatchObject({
      occurredAt,
      ...(work === 'cash'
        ? { eventId: second.event_id, eventSequence: second.sequence }
        : { snapshotPosition: { highWaterSequence: second.sequence, generatedAt: secondSnapshot.generated_at } }),
    });
    await deliverSecond();
    await apply(firstFresh);
    expect.soft(await posting()).toEqual(renewed);
    expect.soft(await attempt()).toEqual(firstResolution);
    host.clock.advance(1_000);
    await assertBlocked();
    if (converted?.kind === 'conversion_accepted') {
      await f.ledger.attempts().update({ attempt_id: converted.attemptId }, { lease_expires_at: new Date(0) });
      expect.soft(await claimAdjustmentCreditWork(db, f.tenant)).toBeUndefined();
    }
    await recordRecoveryEvidence(f, 'route-less watermark', 'after distinct event and older resolution replay', { work });

    const later = { ...firstFresh, snapshot_id: 'second_fresh', high_water_sequence: second.sequence,
      generated_at: new Date(oldTime + 2000).toISOString() };
    await apply(later);
    const resolved = await attempt();
    expect((await posting()).metadata).not.toHaveProperty('deferred_refund_success');
    expect(resolved?.outcome_evidence?.deferred_success_resolutions).toMatchObject([
      { snapshot_high_water_sequence: first.sequence },
      { snapshot_high_water_sequence: second.sequence },
    ]);
    await apply(later);
    await deliverSecond();
    expect(await attempt()).toEqual(resolved);
    expect((await posting()).metadata).not.toHaveProperty('deferred_refund_success');
    if (work === 'cash') {
      host.clock.advance(1_000);
      expect(await restarted.dispatchOutbox(f.tenant, f.connectionId)).toMatchObject({ succeeded: 1 });
      expect(refundRequests).toHaveLength(1);
    } else {
      await runAdjustmentCreditWorker(db, f.tenant);
      expect((await f.credits()).map(row => Number(row.remaining_amount)).sort((a, b) => a - b)).toEqual([5000, 10000]);
      expect(refundRequests).toHaveLength(0);
    }
    await recordRecoveryEvidence(f, 'route-less watermark', 'after fresh matched failure and recovery', { work });
  }, 30_000);

  async function dispatchCashRetry(f: AdjustmentFixture, original: Refund) {
    expect(await retry(f)).toMatchObject({ kind: 'retry_accepted', attemptNumber: 2 });
    expect((await f.engine.dispatchOutbox(f.tenant, f.connectionId)).succeeded).toBe(1);
    const attempt = (await f.ledger.attempts().latest(f.adjustment.adjustment_id, f.leg.leg_id))!;
    const command = await f.cashCommands().where({ command_id: attempt.command_id }).first();
    expect(command).toMatchObject({ status: 'succeeded', payload: {
      remote_refund_id: expect.any(String), remote_transaction_id: expect.any(String), remote_allocation_id: expect.any(String),
    } });
    const refund: Refund = {
      ...original,
      refund_id: command.payload.remote_refund_id,
      transaction_id: command.payload.remote_transaction_id,
      allocation_id: command.payload.remote_allocation_id,
    };
    return { attempt, refund };
  }

  it.each([
    { path: 'event', retryFailure: 'first' },
    { path: 'snapshot', retryFailure: 'first' },
    { path: 'event', retryFailure: 'last' },
  ] as const)('T019 two failures with late $path success (retry failure $retryFailure)', async ({ path, retryFailure }) => {
    const f = await adjustmentFixture(50000, 10000, 'refund', true);
    const original = await failCash(f);
    const successor = await dispatchCashRetry(f, original);
    const originalAttempt = () => f.ledger.attempts().findOne({ attempt_id: f.attempt.attempt_id });
    const before = await originalAttempt();
    const failRetry = () => f.deliver(successor.refund, 'failed');
    if (retryFailure === 'first') {
      expect(await failRetry()).toMatchObject({ status: 'applied' });
      const [{ state }] = await db.transaction(trx => inspectAlgaPayAdjustmentSettlements(trx, f.tenant, f.invoiceId));
      expect(calculateSettlementCapacity(state, 'credit')).toMatchObject({ invoice: { reserved: 10000 } });
    }
    const { snapshot, apply } = failedRefundSnapshot(f, original);
    const successSnapshot = {
      ...snapshot, reversals: [{ ...snapshot.reversals[0], reversal_id: 'late_success_reversal', status: 'succeeded' }],
    };
    const post = () => path === 'event' ? f.deliver(original) : apply(successSnapshot);
    await post();
    if (retryFailure === 'last') expect.soft(await failRetry()).toMatchObject({ status: 'applied' });
    await recordRecoveryEvidence(f, `two failures ${path} ${retryFailure}`, 'after both failures and original success');
    await expectOrdinaryLateRefund(f);
    const posted = await originalAttempt();
    expect(posted).toMatchObject({ state: 'failed', outcome_evidence: {
      ...before!.outcome_evidence, contradictory_success: { transaction_id: original.transaction_id },
    } });
    expect(await f.ledger.attempts().findOne({ attempt_id: successor.attempt.attempt_id })).toMatchObject({
      state: 'failed', outcome_evidence: { status: 'failed', transaction_id: successor.refund.transaction_id },
    });
    await closeContradictoryRefundReview(f);
    await post();
    expect(await failRetry()).toMatchObject({ status: 'applied' });
    expect(await originalAttempt()).toEqual(posted);
    await expectOrdinaryLateRefund(f);
    const [{ state }] = await db.transaction(trx => inspectAlgaPayAdjustmentSettlements(trx, f.tenant, f.invoiceId));
    expect(calculateSettlementCapacity(state, 'credit')).toMatchObject({
      maximumGross: 40000, invoice: { reversed: 10000, reserved: 0, issuedCredit: 0 },
    });
    expect(await db('algapay_reconciliation_discrepancies').where({
      tenant: f.tenant, connection_id: f.connectionId,
    })).toMatchObject([{ status: 'resolved', conflict_kind: 'reversal_mismatch' }]);
    expect(await retry(f, successor.attempt)).toMatchObject({ kind: 'rejected' });
    await f.engine.dispatchOutbox(f.tenant, f.connectionId);
    expect(refundRequests).toHaveLength(1);
    await recordRecoveryEvidence(f, `two failures ${path} ${retryFailure}`, 'after closure and replay');
  }, 30_000);

  function refundPayoutReviews(f: AdjustmentFixture) {
    return db('algapay_reconciliation_discrepancies').where({
      tenant: f.tenant, connection_id: f.connectionId, conflict_kind: 'reversal_mismatch',
    }).orderBy('discrepancy_id');
  }

  it('T019 records both verified cash movements when an in-flight retry also succeeds', async () => {
    const f = await adjustmentFixture(50000, 10000, 'refund', true);
    const original = await failCash(f);
    const successor = await dispatchCashRetry(f, original);
    expect(await f.deliver(original)).toMatchObject({ status: 'applied' });
    await expectOrdinaryLateRefund(f);
    expect(await f.deliver(successor.refund)).toMatchObject({ status: 'applied' });
    expect(await f.deliver(successor.refund)).toMatchObject({ status: 'applied' });
    for (const review of await refundPayoutReviews(f)) await closeRefundReview(f, review.dedupe_key);
    await expectBalances(f, 30000, 10000, 0, 10000);
    expect((await f.payments()).map(row => Number(row.amount)).sort((a, b) => a - b)).toEqual([-10000, -10000, 50000]);
    const effects = await f.effects();
    expect(effects).toEqual(expect.arrayContaining([
      expect.objectContaining({ attempt_id: f.attempt.attempt_id, effect_kind: 'consumed_adjustment', amount_minor: '10000' }),
      expect.objectContaining({ attempt_id: successor.attempt.attempt_id, effect_kind: 'cash_reversal', amount_minor: '10000' }),
    ]));
    expect(effects).toHaveLength(2);
    const [{ state }] = await db.transaction(trx => inspectAlgaPayAdjustmentSettlements(trx, f.tenant, f.invoiceId));
    expect(calculateSettlementCapacity(state, 'credit')).toMatchObject({
      maximumGross: 30000, invoice: { reversed: 20000, reserved: 0, issuedCredit: 0 },
    });
    expect(refundRequests).toHaveLength(1);
  }, 30_000);

  it('T019 repair acceptance reclaims an acknowledged retry after original late success', async () => {
    const f = await adjustmentFixture(50000, 10000, 'refund', true);
    const original = await failCash(f);
    expect(await retry(f)).toMatchObject({ kind: 'retry_accepted', attemptNumber: 2 });
    await control('algapay/faults/lost-response/arm', { operation: 'POST /refunds', mode: 'destroy' });
    expect(await f.engine.dispatchOutbox(f.tenant, f.connectionId)).toMatchObject({ retried: 1 });
    const successor = (await f.ledger.attempts().latest(f.adjustment.adjustment_id, f.leg.leg_id))!;
    const command = () => f.cashCommands().where({ command_id: successor.command_id });
    const acknowledgment = await f.providerRefund({
      idempotencyKey: successor.attempt_id, initiatorReference: successor.attempt_id,
    });
    expect(await f.deliver(acknowledgment)).toMatchObject({ status: 'ignored' });
    expect(await f.payments()).toEqual([f.source]);

    // Persist the response as the interrupted worker would, before local replay.
    const { payload } = await command().first();
    const savedAcknowledgment = {
      ...payload, remote_refund_id: acknowledgment.refund_id, remote_transaction_id: acknowledgment.transaction_id,
      remote_allocation_id: acknowledgment.allocation_id, remote_request_id: acknowledgment.request_id,
      remote_external_reference: acknowledgment.external_reference,
    };
    await command().update({ status: 'in_flight', updated_at: host.clock.now(), payload: savedAcknowledgment });
    expect(await f.deliver(original)).toMatchObject({ status: 'applied' });
    await expectOrdinaryLateRefund(f);
    await command().update({ updated_at: new Date(0) });
    const registry = createAlgaPaySyncHandlerRegistry();
    registerAlgaPayRefundHandlers(registry);
    const restarted = makeMoneyEngine({ registry });
    for (const invalid of [
      { ...payload, remote_refund_id: acknowledgment.refund_id, remote_transaction_id: acknowledgment.transaction_id },
      { ...savedAcknowledgment, remote_request_id: 'another_request' },
    ]) {
      await command().update({ payload: invalid });
      expect(await restarted.dispatchOutbox(f.tenant, f.connectionId)).toMatchObject({ succeeded: 0, deferred: 0 });
      expect(refundRequests).toHaveLength(2);
    }
    await command().update({ payload: savedAcknowledgment });
    const dispatch = await restarted.dispatchOutbox(f.tenant, f.connectionId);
    await recordRecoveryEvidence(f, 'acknowledged retry restart', 'after expired lease recovery', dispatch);
    expect(dispatch).toMatchObject({ succeeded: 1 });
    const payments = await f.payments();
    const effects = await f.effects();
    expect(payments.map(row => Number(row.amount)).sort((a, b) => a - b)).toEqual([-10000, -10000, 50000]);
    expect(effects.map(effect => effect.effect_kind).sort()).toEqual(['cash_reversal', 'consumed_adjustment']);
    await expectBalances(f, 30000, 10000, 0, 10000);
    expect(await f.ledger.attempts().findOne({ attempt_id: successor.attempt_id })).toMatchObject({ state: 'succeeded' });
    expect(await command().first()).toMatchObject({ status: 'succeeded' });
    for (const review of await refundPayoutReviews(f)) await closeRefundReview(f, review.dedupe_key);
    const [{ state }] = await db.transaction(trx => inspectAlgaPayAdjustmentSettlements(trx, f.tenant, f.invoiceId));
    expect(calculateSettlementCapacity(state, 'credit')).toMatchObject({ invoice: { reversed: 20000, reserved: 0 } });
    expect(await restarted.dispatchOutbox(f.tenant, f.connectionId)).toMatchObject({ succeeded: 0 });
    expect(new Set(await f.payments())).toEqual(new Set(payments));
    expect(new Set(await f.effects())).toEqual(new Set(effects));
    expect(refundRequests).toEqual([refundRequests[0], refundRequests[0]]);
  }, 30_000);

  it.each(['event', 'snapshot'] as const)('T019 repair acceptance opens a new Finance review after early closure (%s)', async path => {
    const f = await adjustmentFixture(50000, 10000, 'refund', true);
    const original = await failCash(f);
    const successor = await dispatchCashRetry(f, original);
    expect(await f.deliver(original)).toMatchObject({ status: 'applied' });
    await closeContradictoryRefundReview(f);
    const reviews = () => refundPayoutReviews(f);
    const [closed] = await reviews();
    const deliver = definitiveRefund(f, successor.refund, path);
    await deliver();
    const payments = await f.payments();
    const effects = await f.effects();
    await expectBalances(f, 30000, 10000, 0, 10000);
    expect(payments.map(row => Number(row.amount)).sort((a, b) => a - b)).toEqual([-10000, -10000, 50000]);
    expect(effects.map(effect => effect.effect_kind).sort()).toEqual(['cash_reversal', 'consumed_adjustment']);
    expect(await f.ledger.attempts().findOne({ attempt_id: successor.attempt.attempt_id })).toMatchObject({ state: 'succeeded' });
    const after = await reviews();
    await recordRecoveryEvidence(f, 'early Finance closure', path);
    expect(after).toHaveLength(2);
    expect(after).toContainEqual(closed);
    expect(after.filter(row => row.status === 'open')).toHaveLength(1);
    expect(await retry(f, successor.attempt)).toMatchObject({ code: 'source_unavailable' });
    expect(await convert(f)).toMatchObject({ code: 'source_unavailable' });
    expect(await release(f)).toMatchObject({ code: 'source_unavailable' });
    await expect(db.transaction(trx => inspectAlgaPayAdjustmentSettlements(trx, f.tenant, f.invoiceId)))
      .rejects.toThrow('Resolve the outstanding AlgaPay financial discrepancy');
    await deliver();
    await f.deliver(successor.refund);
    await f.engine.dispatchOutbox(f.tenant, f.connectionId);
    expect(await reviews()).toEqual(after);
    expect(new Set(await f.payments())).toEqual(new Set(payments));
    expect(new Set(await f.effects())).toEqual(new Set(effects));
    await closeRefundReview(f, after.find(row => row.status === 'open')!.dedupe_key);
    const [{ state }] = await db.transaction(trx => inspectAlgaPayAdjustmentSettlements(trx, f.tenant, f.invoiceId));
    expect(calculateSettlementCapacity(state, 'credit')).toMatchObject({ invoice: { reversed: 20000, reserved: 0, issuedCredit: 0 } });
    expect(await retry(f, successor.attempt)).toMatchObject({ kind: 'rejected' });
    expect(refundRequests).toHaveLength(1);
  }, 30_000);

  it.each(['successor', 'corrected before replay', 'stale cut', 'low watermark', 'independent'] as const)(
    'T019 dual-ID snapshot verification (%s)', async scenario => {
      const f = await adjustmentFixture(50000, 10000, 'refund', true);
      let refund: Refund;
      let attempt = f.attempt;
      if (scenario === 'successor') {
        await failCash(f);
        expect(await retry(f)).toMatchObject({ kind: 'retry_accepted', attemptNumber: 2 });
        await control('algapay/faults/lost-response/arm', { operation: 'POST /refunds', mode: 'destroy' });
        expect(await f.engine.dispatchOutbox(f.tenant, f.connectionId)).toMatchObject({ retried: 1 });
        attempt = (await f.ledger.attempts().latest(f.adjustment.adjustment_id, f.leg.leg_id))!;
        refund = await f.providerRefund({ idempotencyKey: attempt.attempt_id, initiatorReference: attempt.attempt_id });
      } else {
        refund = await beginRefundRecovery(f, true);
      }
      const { snapshot, apply } = failedRefundSnapshot(f, refund);
      const corrected = { ...snapshot.reversals[0], status: 'succeeded', reversal_id: 'dual_identifier_reversal' };
      const incompatible = { ...corrected, transaction_id: 'wrong_transaction', allocation_id: 'wrong_allocation' };
      const independent = { ...incompatible, transaction_id: 'another_transaction', allocation_id: 'another_allocation', reversal_id: 'another_reversal' };
      await apply({ ...snapshot, reversals: scenario === 'independent' ? [incompatible, independent] : [incompatible] });
      host.clock.advance(1000);
      const authoritative = { ...snapshot, snapshot_id: 'corrected_snapshot', generated_at: host.clock.now().toISOString(), reversals: [corrected] };
      const insufficientSnapshot = scenario === 'stale cut' || scenario === 'low watermark';
      if (scenario === 'corrected before replay' || insufficientSnapshot) {
        await apply({
          ...authoritative,
          ...(scenario === 'stale cut' && { generated_at: snapshot.generated_at }),
          ...(scenario === 'low watermark' && { high_water_sequence: snapshot.high_water_sequence - 1 }),
        });
        host.clock.advance(1000);
      }
      await f.cashCommands().where({ command_id: attempt.command_id }).update({ next_attempt_at: host.clock.now() });
      expect(await f.engine.dispatchOutbox(f.tenant, f.connectionId)).toMatchObject({ succeeded: 1 });
      const reviews = refundIdentityReviews(f);
      if (scenario !== 'corrected before replay') {
        expect(await reviews().where({ status: 'open' })).toHaveLength(scenario === 'independent' ? 2 : 1);
        host.clock.advance(1000);
        await apply({ ...authoritative, generated_at: host.clock.now().toISOString() });
      }
      const after = await reviews();
      await recordRecoveryEvidence(f, 'dual-ID snapshot verification', scenario);
      expect(after.filter(review => review.status === 'resolved')).toMatchObject([{
        history: [
          { action: 'detected', metadata: { observed_transaction_id: incompatible.transaction_id } },
          { action: 'refund_identity_verified', metadata: { command_id: attempt.command_id } },
        ],
      }]);
      const observation = await db('algapay_transaction_identities').where({
        tenant: f.tenant, connection_id: f.connectionId, transaction_id: incompatible.transaction_id,
      }).first();
      expect(observation.metadata.archived_deferred_refunds).toMatchObject([{
        evidence: { transactionId: incompatible.transaction_id, allocationId: incompatible.allocation_id,
          snapshotReversalId: incompatible.reversal_id },
      }]);
      expect(observation.metadata).not.toHaveProperty('deferred_refund');
      if (scenario === 'independent') {
        expect(await f.payments()).toHaveLength(2);
        expect(after.filter(review => review.status === 'open')).toMatchObject([{
          history: [{ action: 'detected', metadata: { observed_transaction_id: independent.transaction_id } }],
        }]);
        await expect(db.transaction(trx => inspectAlgaPayAdjustmentSettlements(trx, f.tenant, f.invoiceId)))
          .rejects.toThrow('Reconcile the conflicting AlgaPay refund identity');
        await expectBalances(f, 40000, 10000, 0);
      } else {
        await expectReconciledOrdinaryRefund(f, 3);
      }
    }, 30_000);

  it.each([
    ['null routing', { request_id: null, external_reference: null }, false],
    ['omitted routing', {}, false],
    ['external reference only', { request_id: null, external_reference: 'invoice' }, false],
    ['request only', { request_id: 'request' }, false],
    ['external reference only, historical deferred row', { external_reference: 'invoice' }, true],
  ] as const)('T019 reconciles incomplete refund snapshot routing through the sync engine (%s)', async (scenario, routing, historical) => {
    const f = await adjustmentFixture(50000, 10000, 'refund', true);
    const refund = await beginRefundRecovery(f, true);
    const { snapshot } = failedRefundSnapshot(f, refund);
    const { request_id, external_reference, ...reversal } = snapshot.reversals[0];
    const corrected = { ...reversal, status: 'succeeded', request_id, external_reference };
    const incompatible = {
      ...reversal, status: 'succeeded', transaction_id: 'wrong_transaction', allocation_id: 'wrong_allocation',
      ...routing,
      ...('external_reference' in routing && routing.external_reference && { external_reference: f.invoiceId }),
      ...('request_id' in routing && routing.request_id && { request_id: f.requestId }),
    };
    let page: unknown;
    const engine = makeMoneyEngine({
      clientFactory: accessToken => new AlgaPayClient({
        environment: 'sandbox', baseUrl: apiBaseUrl, accessToken,
        clock: () => host.clock.now(),
        fetch: async url => {
          expect(new URL(String(url)).pathname).toBe('/v1/snapshot');
          return Response.json(page);
        },
      }),
    });
    async function deliver(row: Omit<typeof incompatible, 'kind'> & { kind: 'refund' | 'return' | 'dispute' }) {
      host.clock.advance(1000);
      page = {
        snapshot_id: randomUUID(), generated_at: host.clock.now().toISOString(),
        high_water_cursor: 'repair_cursor', high_water_sequence: ++syntheticSequence,
        open_payment_requests: [], transactions: [], reversals: [row], next_page_token: null, has_more: false,
      };
      return engine.repairFromSnapshot(f.tenant, f.connectionId);
    }

    for (const kind of ['return', 'dispute'] as const) {
      await expect(deliver({ ...incompatible, kind })).rejects.toThrow(/response.*validat|invalid.*response/i);
    }
    const reviews = refundIdentityReviews(f);
    await expect(deliver(incompatible)).resolves.toMatchObject({ pageCount: 1 });
    const [ingested] = await reviews();
    expect(ingested).toMatchObject({
      status: 'open',
      history: [{ action: 'detected', metadata: { observed_snapshot_reversal_id: reversal.reversal_id } }],
    });
    // Earlier deployments could persist this observation without journaling it.
    if (historical) await reviews().where({ discrepancy_id: ingested.discrepancy_id }).delete();
    await replayRefundAcknowledgment(f);
    const journal = await reviews();
    expect(journal).toMatchObject([{
      status: 'open',
      history: [{ action: 'detected', metadata: { observed_snapshot_reversal_id: reversal.reversal_id } }],
    }]);
    if (!historical) expect(journal).toEqual([ingested]);
    const [opened] = journal;
    await expectRefundRecoveryHeld(f);
    await expect(db.transaction(trx => inspectAlgaPayAdjustmentSettlements(trx, f.tenant, f.invoiceId)))
      .rejects.toThrow(/reconcile/i);
    expect(await f.payments()).toEqual([f.source]);
    expect(await f.effects()).toEqual([]);
    await recordRecoveryEvidence(f, scenario, 'after wire ingestion and acknowledgment replay');

    await deliver(corrected);
    expect(await reviews()).toMatchObject([{ discrepancy_id: opened.discrepancy_id, status: 'resolved',
      history: [...opened.history, expect.objectContaining({ action: 'refund_identity_verified' })],
    }]);
    const row = await db('algapay_transaction_identities').where({
      tenant: f.tenant, connection_id: f.connectionId, transaction_id: incompatible.transaction_id,
    }).first();
    expect(row.metadata).not.toHaveProperty('deferred_refund');
    expect(row.metadata.archived_deferred_refunds).toMatchObject([{ evidence: {
      snapshotReversalId: reversal.reversal_id,
      requestId: 'request_id' in routing && routing.request_id ? f.requestId : null,
      externalReference: 'external_reference' in routing && routing.external_reference ? f.invoiceId : null,
    } }]);
    await expectReconciledOrdinaryRefund(f, 3);
    await recordRecoveryEvidence(f, scenario, 'after authoritative wire correction');
  }, 30_000);

  it.each(['same watermark', 'historical duplicates', 'higher watermark'] as const)(
    'T019 retires equivalent deferred refund snapshots (%s)', async scenario => {
      const f = await adjustmentFixture(50000, 10000, 'refund', true);
      const refund = await beginRefundRecovery(f, true);
      const { snapshot, apply } = failedRefundSnapshot(f, refund);
      const corrected = { ...snapshot.reversals[0], status: 'succeeded', reversal_id: 'repeated_reversal' };
      const incomplete = {
        ...corrected, transaction_id: 'wrong_transaction', allocation_id: 'wrong_allocation',
        request_id: null, external_reference: null,
      };
      const sequence = ++syntheticSequence;
      const higherSequence = ++syntheticSequence;
      const firstAt = new Date(Date.parse(snapshot.generated_at) + 60_000).toISOString();
      const reissuedAt = new Date(Date.parse(firstAt) + 1000).toISOString();
      const higherAt = new Date(Date.parse(firstAt) + 2000).toISOString();
      const correctionAt = new Date(Date.parse(firstAt) + 3000).toISOString();
      const finalAt = new Date(Date.parse(firstAt) + 4000).toISOString();
      const deliver = (row: typeof incomplete | typeof corrected, generatedAt: string, watermark: number) =>
        apply({
          ...snapshot, snapshot_id: randomUUID(), generated_at: generatedAt,
          high_water_sequence: watermark, reversals: [row],
        }, () => undefined);
      const observation = () => db('algapay_transaction_identities').where({
        tenant: f.tenant, connection_id: f.connectionId, transaction_id: incomplete.transaction_id,
      });
      const reviews = refundIdentityReviews(f);
      await deliver(incomplete, firstAt, sequence);
      await deliver(incomplete, reissuedAt, sequence);
      if (scenario === 'historical duplicates') {
        // Recreate the persisted shape from before deferred storage deduplicated reissued cuts.
        const { metadata } = await observation().first();
        const { evidence, eventId, occurredAt, snapshotPosition } = metadata.deferred_refund;
        const first = { evidence, eventId, occurredAt, snapshotPosition };
        await observation().update({ metadata: {
          ...metadata, deferred_refund: {
            ...first, primaryObservations: [{
              ...first, snapshotPosition: { ...first.snapshotPosition, generatedAt: reissuedAt },
            }],
          },
        } });
      }
      if (scenario === 'higher watermark') await deliver(incomplete, higherAt, higherSequence);

      await replayRefundAcknowledgment(f);
      const [open] = await reviews();
      expect(open.status).toBe('open');
      expect(open.history.map((entry: { metadata: { snapshot_high_water_sequence: number } }) =>
        entry.metadata.snapshot_high_water_sequence)).toEqual(scenario === 'higher watermark' ? [sequence, higherSequence] : [sequence]);
      await expectRefundRecoveryHeld(f);
      expect(await f.payments()).toEqual([f.source]);
      await recordRecoveryEvidence(f, scenario, 'after repeated delivery and acknowledgment replay');

      await deliver(corrected, correctionAt, sequence);
      if (scenario === 'higher watermark') {
        const held = await observation().first();
        expect(held.metadata.deferred_refund).toMatchObject({
          snapshotPosition: { generatedAt: higherAt, highWaterSequence: higherSequence },
          primaryObservations: [],
        });
        expect((await reviews())[0].status).toBe('open');
        await expectRefundRecoveryHeld(f);
        await expectBalances(f, 40000, 10000, 0);
        expect(await f.payments()).toHaveLength(2);
        await recordRecoveryEvidence(f, scenario, 'older proof leaves newer evidence held');
        await deliver(corrected, finalAt, higherSequence);
      }
      const resolved = await reviews();
      expect(resolved).toMatchObject([{ discrepancy_id: open.discrepancy_id, status: 'resolved',
        history: expect.arrayContaining(open.history),
      }]);
      const settled = await observation().first();
      const archivedTimes = (settled.metadata.archived_deferred_refunds ?? []).map(
        (row: { snapshotPosition: { generatedAt: string } }) => row.snapshotPosition.generatedAt,
      );
      await recordRecoveryEvidence(f, scenario, 'after verification');
      expect.soft(settled.metadata).not.toHaveProperty('deferred_refund');
      expect.soft(archivedTimes).toEqual(
        scenario === 'historical duplicates' ? [firstAt, reissuedAt] :
          scenario === 'higher watermark' ? [firstAt, higherAt] : [firstAt],
      );
      await expectReconciledOrdinaryRefund(f, 3);
    }, 30_000,
  );

  it.each([
    ['retry', 'in order'], ['conversion', 'in order'], ['release', 'in order'],
    ['retry', 'out of order'], ['conversion', 'out of order'], ['release', 'out of order'],
  ] as const)('T019 keeps %s held on a correction older than the latest equivalent success (%s)', async (operation, order) => {
    const recover = { retry, conversion: convert, release }[operation];
    const f = await adjustmentFixture(50000, 10000, 'refund', true);
    const failure = await failCash(f);
    const { snapshot, apply } = failedRefundSnapshot(f, failure);
    // The provider clock leads ours, so every cut is newer than our local rows.
    const base = Date.parse(snapshot.generated_at) + 60_000;
    const cut = (offset: number) => new Date(base + offset).toISOString();
    const sequence = ++syntheticSequence;
    const failed = snapshot.reversals[0];
    const success = { ...failed, status: 'succeeded', request_id: null, external_reference: null };
    const deliver = (offset: number, row: typeof failed | typeof success) => apply({
      ...snapshot, snapshot_id: randomUUID(), generated_at: cut(offset), high_water_sequence: sequence, reversals: [row],
    }, () => undefined);
    const held = () => db('algapay_transaction_identities').where({
      tenant: f.tenant, connection_id: f.connectionId, transaction_id: failure.transaction_id,
    }).first();
    const reviews = refundIdentityReviews(f);
    const [first, second] = order === 'in order' ? [1000, 3000] : [3000, 1000];

    await deliver(first, success);
    await deliver(second, success);
    const stored = (await held()).metadata.deferred_refund_success;
    expect(stored.snapshotPosition).toEqual({
      generatedAt: cut(first), highWaterSequence: sequence,
      ...(order === 'in order' && { latestGeneratedAt: cut(3000) }),
    });
    expect(stored).not.toHaveProperty('earlierObservations');
    const open = await reviews();
    expect(open).toMatchObject([{ status: 'open', history: [{ action: 'detected' }] }]);
    await deliver(3000, success);
    expect(await reviews()).toEqual(open);

    await deliver(2000, failed);
    expect(await reviews()).toEqual(open);
    expect((await held()).metadata.deferred_refund_success).toEqual(stored);
    await expectRefundRecoveryHeld(f);
    expect(refundRequests).toEqual([]);

    await deliver(4000, failed);
    expect(await reviews()).toMatchObject([{ status: 'resolved' }]);
    expect((await held()).metadata).not.toHaveProperty('deferred_refund_success');
    const accepted = await recover(f);
    expect(accepted).toMatchObject({ kind: `${operation}_accepted` });
    expect(await recover(f)).toEqual(accepted);
    expect(await f.payments()).toEqual([f.source]);
  }, 30_000);

  it.each(['journaled reissue', 'historical duplicates', 'unjournaled duplicate'] as const)(
    'T019 keeps a dual-ID correction older than the latest equivalent success held (%s)', async scenario => {
      const f = await adjustmentFixture(50000, 10000, 'refund', true);
      const refund = await beginRefundRecovery(f, true);
      const { snapshot, apply } = failedRefundSnapshot(f, refund);
      const corrected = { ...snapshot.reversals[0], status: 'succeeded', reversal_id: 'reissued_reversal' };
      const incomplete = {
        ...corrected, transaction_id: 'wrong_transaction', allocation_id: 'wrong_allocation',
        request_id: null, external_reference: null,
      };
      const base = Date.parse(snapshot.generated_at) + 60_000;
      const cut = (offset: number) => new Date(base + offset).toISOString();
      const sequence = ++syntheticSequence;
      const deliver = (offset: number, row: typeof incomplete | typeof corrected) => apply({
        ...snapshot, snapshot_id: randomUUID(), generated_at: cut(offset), high_water_sequence: sequence, reversals: [row],
      }, () => undefined);
      const observation = () => db('algapay_transaction_identities').where({
        tenant: f.tenant, connection_id: f.connectionId, transaction_id: incomplete.transaction_id,
      });
      const reviews = refundIdentityReviews(f);
      // The shape stored before reissued cuts were deduplicated.
      const storeDuplicate = async () => {
        const { metadata } = await observation().first();
        const { evidence, eventId, occurredAt, snapshotPosition } = metadata.deferred_refund;
        const first = { evidence, eventId, occurredAt, snapshotPosition };
        await observation().update({ metadata: { ...metadata, deferred_refund: {
          ...first, primaryObservations: [{ ...first, snapshotPosition: { ...snapshotPosition, generatedAt: cut(2000) } }],
        } } });
      };

      await deliver(0, incomplete);
      if (scenario === 'journaled reissue') await deliver(2000, incomplete);
      if (scenario === 'historical duplicates') await storeDuplicate();
      await replayRefundAcknowledgment(f);
      if (scenario === 'unjournaled duplicate') await storeDuplicate();
      const [open] = await reviews();
      expect(open).toMatchObject({ status: 'open', history: [{ action: 'detected' }] });
      expect(open.history).toHaveLength(1);
      expect(open.history[0].metadata.snapshot_generated_at).toBe(cut(0));
      expect(open.history[0].metadata.snapshot_latest_generated_at)
        .toBe(scenario === 'unjournaled duplicate' ? undefined : cut(2000));

      await deliver(1000, corrected);
      expect((await reviews())[0]).toMatchObject({ status: 'open' });
      const stillHeld = (await observation().first()).metadata;
      const { primaryObservations, ...primary } = stillHeld.deferred_refund;
      expect(Math.max(...[primary, ...(primaryObservations ?? [])].map(item =>
        Date.parse(item.snapshotPosition.latestGeneratedAt ?? item.snapshotPosition.generatedAt)))).toBe(base + 2000);
      expect(stillHeld).not.toHaveProperty('archived_deferred_refunds');
      await expectRefundRecoveryHeld(f);
      await expectBalances(f, 40000, 10000, 0);
      expect(await f.payments()).toHaveLength(2);

      await deliver(3000, corrected);
      expect(await reviews()).toMatchObject([{ discrepancy_id: open.discrepancy_id, status: 'resolved' }]);
      expect((await observation().first()).metadata).not.toHaveProperty('deferred_refund');
      await expectReconciledOrdinaryRefund(f, 3);
    }, 30_000,
  );

  it('T019 advances freshness for repeated primary and opposite deferred observations only forward', async () => {
    const f = await adjustmentFixture(50000, 10000, 'refund', true);
    const refund = await beginRefundRecovery(f, true);
    const { snapshot, apply } = failedRefundSnapshot(f, refund);
    const success = {
      ...snapshot.reversals[0], status: 'succeeded', reversal_id: 'two_sided_reversal',
      request_id: null, external_reference: null,
    };
    const failed = { ...success, status: 'failed' };
    const base = Date.parse(snapshot.generated_at) + 60_000;
    const cut = (offset: number) => new Date(base + offset).toISOString();
    const sequence = ++syntheticSequence;
    const deliver = (offset: number, row: typeof success) => apply({
      ...snapshot, snapshot_id: randomUUID(), generated_at: cut(offset), high_water_sequence: sequence, reversals: [row],
    }, () => undefined);
    const stored = async () => (await db('algapay_transaction_identities').where({
      tenant: f.tenant, connection_id: f.connectionId, transaction_id: success.transaction_id,
    }).first()).metadata.deferred_refund;
    const reviews = refundIdentityReviews(f);
    const position = (latest: number) => ({
      generatedAt: cut(0), highWaterSequence: sequence, latestGeneratedAt: cut(latest),
    });

    await deliver(0, success);
    await deliver(0, failed);
    await deliver(2000, success);
    await deliver(3000, failed);
    const advanced = await stored();
    expect(advanced.snapshotPosition).toEqual(position(2000));
    expect(advanced.oppositeObservations).toMatchObject([{ snapshotPosition: position(3000) }]);
    const journaled = await reviews();
    expect(journaled.flatMap(review => review.history).map(entry => [
      entry.metadata.observed_status, entry.metadata.snapshot_generated_at, entry.metadata.snapshot_latest_generated_at,
    ])).toEqual([['succeeded', cut(0), cut(2000)], ['failed', cut(0), cut(3000)]]);

    await deliver(1000, success);
    await deliver(3000, failed);
    expect(await stored()).toEqual(advanced);
    expect(await reviews()).toEqual(journaled);
  }, 30_000);

  it.each(['A', 'B', 'C'] as const)('T019 stable reversal repair case %s', async scenario => {
    const f = await adjustmentFixture(50000, 10000, 'refund', true);
    const queued = scenario === 'C' ? await f.submitAdjustment() : undefined;
    const queuedCommand = () => f.cashCommands().where({ command_id: queued!.command.command_id });
    if (queued) await queuedCommand().update({ next_attempt_at: new Date('2099-01-01') });
    const commandCount = queued ? 2 : 1;
    const remaining = queued ? 30000 : 40000;
    const refund = await beginRefundRecovery(f, scenario === 'C');
    const { snapshot, apply } = failedRefundSnapshot(f, refund);
    const corrected = { ...snapshot.reversals[0], status: 'succeeded', reversal_id: 'stable_reversal' };
    const incompatible = {
      ...corrected, transaction_id: 'wrong_transaction', allocation_id: 'wrong_allocation',
      ...(scenario === 'C' && { request_id: null, external_reference: null }),
    };
    const reviews = refundIdentityReviews(f);
    const deliver = async (reversal: typeof incompatible) => {
      host.clock.advance(1000);
      await apply({ ...snapshot, generated_at: host.clock.now().toISOString(), reversals: [reversal] }, () => undefined);
    };
    if (scenario === 'A') {
      await deliver(corrected);
      await expectReconciledOrdinaryRefund(f, 2);
    }
    await deliver(incompatible);
    if (scenario === 'C') await replayRefundAcknowledgment(f, commandCount);
    const before = await reviews();
    await recordRecoveryEvidence(f, scenario, 'after incompatible snapshot');
    expect(before).toMatchObject([{ status: 'open', history: [{
      action: 'detected', metadata: {
        refund_snapshot_reversal_identity: expect.any(String), observed_snapshot_reversal_id: corrected.reversal_id,
      },
    }] }]);
    await expectRefundRecoveryHeld(f, commandCount);
    await expect(db.transaction(trx => inspectAlgaPayAdjustmentSettlements(trx, f.tenant, f.invoiceId)))
      .rejects.toThrow(/reconcil/i);
    if (scenario === 'A') {
      expect((await f.payments()).map(row => Number(row.amount)).sort((a, b) => a - b)).toEqual([-10000, 50000]);
      expect(await f.effects()).toHaveLength(2);
      await expectBalances(f, 40000, 10000, 0);
    } else {
      expect(await f.payments()).toEqual([f.source]);
      expect(await f.effects()).toEqual([]);
      await expectBalances(f, 50000, 0, 0);
    }
    expect(refundRequests).toHaveLength(scenario === 'C' ? 3 : 2);

    const readObservation = () => db('algapay_transaction_identities').where({
      tenant: f.tenant, connection_id: f.connectionId, transaction_id: incompatible.transaction_id,
    }).first();
    if (queued) {
      expect(await readObservation()).toMatchObject({
        metadata: { deferred_refund: { evidence: { snapshotReversalId: corrected.reversal_id, requestId: null } } },
      });
      await deliver({ ...snapshot.reversals[0], reversal_id: 'distinct_failure' });
      await expectRefundRecoveryHeld(f, commandCount);
      expect(await f.ledger.attempts().findOne({ attempt_id: f.attempt.attempt_id })).toMatchObject({
        state: 'failed', outcome_evidence: { status: 'failed' },
      });
      const registry = createAlgaPaySyncHandlerRegistry();
      registerAlgaPayMoneyPostingHandlers(registry);
      registerAlgaPayRefundHandlers(registry);
      await queuedCommand().update({ next_attempt_at: host.clock.now() });
      const dispatch = await makeMoneyEngine({ registry }).dispatchOutbox(f.tenant, f.connectionId);
      expect(dispatch).toMatchObject({ succeeded: 0, deferred: 1 });
      expect(await queuedCommand().first()).toMatchObject({
        status: 'pending', attempt_count: 0, last_error_code: 'refund_reconciliation_required',
      });
      await runAdjustmentCreditWorker(db, f.tenant);
      expect(await f.credits()).toEqual(f.originalCredit);
      expect(await f.payments()).toEqual([f.source]);
      expect(refundRequests).toHaveLength(3);
      await recordRecoveryEvidence(f, scenario, 'different reversal failed', dispatch);
    }
    // An independent settlement already under review must stay held.
    const independent = scenario === 'C' ? await adjustmentFixture(50000, 10000, 'refund', { submit: true, scope: f }) : undefined;
    if (independent) await deliverConflictingRefund(independent, await failCash(independent));
    const independentReviews = independent && await refundIdentityReviews(independent)();

    await deliver(corrected);
    const after = await reviews();
    await recordRecoveryEvidence(f, scenario, 'after one authoritative correction');
    expect(after).toMatchObject([{ status: 'resolved', history: expect.arrayContaining(before[0].history) }]);
    expect(after[0].history.at(-1)).toMatchObject({
      action: 'refund_identity_verified', metadata: { snapshot_reversal_id: corrected.reversal_id },
    });
    if (independent) {
      const observation = await readObservation();
      expect(observation.metadata).not.toHaveProperty('deferred_refund');
      expect(observation.metadata.archived_deferred_refunds).toMatchObject([{ evidence: {
        snapshotReversalId: corrected.reversal_id, transactionId: incompatible.transaction_id,
        requestId: null, externalReference: null,
      } }]);
      expect(await refundPayoutReviews(f)).toMatchObject([{ status: 'open' }]);
      await expectRefundRecoveryHeld(f, commandCount + 1);
      expect(await refundIdentityReviews(independent)()).toEqual(independentReviews);
      expect(await convert(independent)).toMatchObject({ code: 'source_unavailable' });
      await closeContradictoryRefundReview(f);
    }
    await expectReconciledOrdinaryRefund(f, scenario === 'C' ? 3 : 2, remaining);
    await deliver(corrected);
    expect(await reviews()).toEqual(after);
    await expectReconciledOrdinaryRefund(f, scenario === 'C' ? 3 : 2, remaining);
    await recordRecoveryEvidence(f, scenario, 'after corrected replay and Finance disposition');

    if (scenario === 'A') {
      const sibling = await f.submitAdjustment();
      expect(await f.engine.dispatchOutbox(f.tenant, f.connectionId)).toMatchObject({ succeeded: 1 });
      const command = await f.cashCommands().where({ command_id: sibling.attempt.command_id }).first();
      await deliver({
        ...corrected, reversal_id: 'independent_reversal',
        transaction_id: command.payload.remote_transaction_id, allocation_id: command.payload.remote_allocation_id,
      });
      expect(await f.ledger.effects().findMany({ leg_id: sibling.leg.leg_id })).toHaveLength(2);
      expect((await f.payments()).map(row => Number(row.amount)).sort((a, b) => a - b)).toEqual([-10000, -10000, 50000]);
      await expectBalances(f, 30000, 20000, 0);
      expect(refundRequests).toHaveLength(3);
      const [{ state }] = await db.transaction(trx => inspectAlgaPayAdjustmentSettlements(trx, f.tenant, f.invoiceId));
      expect(calculateSettlementCapacity(state, 'credit')).toMatchObject({ maximumGross: 30000 });
      await recordRecoveryEvidence(f, scenario, 'after distinct refund');
    }
    if (scenario === 'B') {
      await deliver({ ...incompatible, allocation_id: corrected.allocation_id, reversal_id: 'independent_reversal' });
      await deliver(corrected);
      expect((await reviews()).filter(review => review.status === 'open')).toMatchObject([{
        history: expect.arrayContaining([expect.objectContaining({
          action: 'detected', metadata: expect.objectContaining({
            observed_transaction_id: incompatible.transaction_id,
          }),
        })]),
      }]);
      expect(await f.payments()).toHaveLength(2);
      await expectRefundRecoveryHeld(f, commandCount);
      expect(refundRequests).toHaveLength(2);
      await recordRecoveryEvidence(f, scenario, 'independent reversal remains held');
    }
  }, 30_000);

  it('T019 pre-ack snapshot replay verifies a corrected definitive failure', async () => {
    const f = await adjustmentFixture(50000, 10000, 'refund', true);
    const refund = await beginRefundRecovery(f, true);
    const { snapshot, apply } = failedRefundSnapshot(f, refund);
    const [corrected] = snapshot.reversals;
    const incompatible = { ...corrected, transaction_id: 'wrong_transaction', allocation_id: 'wrong_allocation' };
    await apply({ ...snapshot, reversals: [incompatible] });
    host.clock.advance(1000);
    await apply({ ...snapshot, generated_at: host.clock.now().toISOString() });
    host.clock.advance(1000);

    await replayRefundAcknowledgment(f);
    await recordRecoveryEvidence(f, 'failed snapshot before acknowledgment', 'after replay');
    expect(await refundIdentityReviews(f)()).toMatchObject([{
      status: 'resolved',
      history: [
        { action: 'detected', metadata: { observed_transaction_id: incompatible.transaction_id } },
        { action: 'refund_identity_verified', metadata: { status: 'failed', command_id: f.attempt.command_id } },
      ],
    }]);
    const observation = await db('algapay_transaction_identities').where({
      tenant: f.tenant, connection_id: f.connectionId, transaction_id: incompatible.transaction_id,
    }).first();
    expect(observation.metadata.archived_deferred_refunds).toMatchObject([{
      evidence: { transactionId: incompatible.transaction_id, allocationId: incompatible.allocation_id },
    }]);
    expect(observation.metadata).not.toHaveProperty('deferred_refund');
    expect(await f.payments()).toEqual([f.source]);
    expect(await f.effects()).toEqual([]);
    expect(await retry(f)).toMatchObject({ kind: 'retry_accepted', attemptNumber: 2 });
    expect(refundRequests).toHaveLength(3);
  }, 30_000);

  const siblingOutcomes = (['succeeded', 'failed'] as const).flatMap(first =>
    (['succeeded', 'failed'] as const).flatMap(second =>
      [true, false].map(secondFirst => ({ first, second, secondFirst }))));

  it.each(siblingOutcomes)('T019 pre-ack snapshot replay verifies distinct sibling refunds ($first, $second, second first: $secondFirst)', async ({
    first: firstStatus, second: secondStatus, secondFirst,
  }) => {
    const f = await adjustmentFixture(50000, 10000, 'refund', true);
    const other = await f.submitAdjustment();
    const reserved = await f.submitAdjustment();
    const second = () => f.cashCommands().where({ command_id: other.command.command_id });
    const later = new Date('2099-01-01');
    await second().update({ next_attempt_at: later });
    await f.cashCommands().where({ command_id: reserved.command.command_id }).update({ next_attempt_at: later });
    const firstRefund = await beginRefundRecovery(f, true);
    const firstRequest = refundRequests[0];
    await f.commandQuery().update({ next_attempt_at: later });
    await second().update({ next_attempt_at: host.clock.now() });
    await control('algapay/faults/lost-response/arm', { operation: 'POST /refunds', mode: 'destroy' });
    expect(await f.engine.dispatchOutbox(f.tenant, f.connectionId)).toMatchObject({ retried: 1 });
    const secondRequest = refundRequests.at(-1);
    const secondRefund = await f.providerRefund({ idempotencyKey: other.leg.leg_id, initiatorReference: other.leg.leg_id });

    const { snapshot, apply } = failedRefundSnapshot(f, firstRefund);
    const siblings = [
      { refund: firstRefund, leg: f.leg, status: firstStatus },
      { refund: secondRefund, leg: other.leg, status: secondStatus },
    ];
    const reversals = siblings.map(({ refund, status }) => ({
      ...failedRefundSnapshot(f, refund).snapshot.reversals[0], status, reversal_id: refund.refund_id,
    }));
    await apply({ ...snapshot, reversals });
    expect(await f.payments()).toEqual([f.source]);
    host.clock.advance(1000);
    await second().update({ next_attempt_at: later });
    for (const query of secondFirst ? [second, f.commandQuery] : [f.commandQuery, second]) {
      await query().update({ next_attempt_at: host.clock.now() });
      expect(await f.engine.dispatchOutbox(f.tenant, f.connectionId)).toMatchObject({ succeeded: 1 });
    }

    await recordRecoveryEvidence(f, 'distinct sibling refunds before acknowledgment',
      `${firstStatus}, ${secondStatus}, second first: ${secondFirst}`);
    expect(await refundIdentityReviews(f)().where({ status: 'open' })).toEqual([]);
    const paid = siblings.filter(({ status }) => status === 'succeeded');
    const reversed = paid.length * 10000;
    expect((await f.payments()).map(row => Number(row.amount)).sort((a, b) => a - b))
      .toEqual([...paid.map(() => -10000), 50000]);
    for (const { leg, status } of siblings) {
      expect(await f.ledger.legs().findOne({ leg_id: leg.leg_id })).toMatchObject({ state: status });
      const effects = await f.ledger.effects().findMany({ leg_id: leg.leg_id });
      expect(effects.map(row => [row.effect_kind, Number(row.amount_minor)]).sort()).toEqual(status === 'failed' ? [] : [
        ['cash_reversal', 10000], ['consumed_adjustment', 10000],
      ]);
    }
    await expectBalances(f, 50000 - reversed, reversed, 0);
    const [{ state }] = await db.transaction(trx => inspectAlgaPayAdjustmentSettlements(trx, f.tenant, f.invoiceId));
    expect(calculateSettlementCapacity(state, 'credit')).toMatchObject({
      maximumGross: 20000, invoice: { reversed, reserved: 30000 - reversed },
    });
    expect(refundRequests).toEqual([
      firstRequest, firstRequest, secondRequest, secondRequest,
      ...(secondFirst ? [secondRequest, firstRequest] : [firstRequest, secondRequest]),
    ]);
  }, 30_000);

  it('T019 repair acceptance reconciles both incorrect IDs on a pre-ack snapshot reversal', async () => {
    const f = await adjustmentFixture(50000, 10000, 'refund', true);
    const refund = await beginRefundRecovery(f, true);
    const { snapshot, apply } = failedRefundSnapshot(f, refund);
    const corrected = { ...snapshot.reversals[0], status: 'succeeded', reversal_id: 'dual_identifier_reversal' };
    const incompatible = { ...corrected, transaction_id: 'wrong_transaction', allocation_id: 'wrong_allocation' };
    const incompatibleSnapshot = { ...snapshot, reversals: [incompatible] };
    await apply(incompatibleSnapshot);
    await replayRefundAcknowledgment(f);
    const reviews = refundIdentityReviews(f);
    const before = await reviews();
    await recordRecoveryEvidence(f, 'dual identifier snapshot', 'after exact POST replay');
    expect(before).toMatchObject([{ status: 'open' }]);
    await expectRefundRecoveryHeld(f);
    expect(await f.payments()).toEqual([f.source]);
    expect(await f.effects()).toEqual([]);

    const independent = await adjustmentFixture(50000, 10000, 'refund', { submit: true, scope: f });
    const failure = await failCash(independent);
    await independent.deliver({ ...failure, allocation_id: 'independent_wrong_allocation' });
    const independentHistory = await refundIdentityReviews(independent)();
    expect(independentHistory).toMatchObject([{ status: 'open' }]);

    host.clock.advance(1000);
    const authoritative = { ...snapshot, snapshot_id: 'corrected_snapshot',
      generated_at: host.clock.now().toISOString(), reversals: [corrected] };
    await apply(authoritative);
    const after = await reviews();
    expect(after).toMatchObject([{ status: 'resolved', history: expect.arrayContaining(before[0].history) }]);
    const observation = await db('algapay_transaction_identities').where({
      tenant: f.tenant, connection_id: f.connectionId, transaction_id: incompatible.transaction_id,
    }).first();
    expect(observation.metadata.archived_deferred_refunds).toMatchObject([{
      evidence: { transactionId: incompatible.transaction_id, allocationId: incompatible.allocation_id,
        snapshotReversalId: incompatible.reversal_id },
    }]);
    expect(observation.metadata).not.toHaveProperty('deferred_refund');
    await apply(incompatibleSnapshot);
    await apply(authoritative);
    expect(await reviews()).toEqual(after);
    expect(await refundIdentityReviews(independent)()).toEqual(independentHistory);
    expect(await convert(independent)).toMatchObject({ code: 'source_unavailable' });
    await expectReconciledOrdinaryRefund(f, 3);
    await recordRecoveryEvidence(f, 'dual identifier snapshot', 'after authoritative verification and replay');
  }, 30_000);

  it('T019 resolves deferred original success after the retry succeeded', async () => {
    const f = await adjustmentFixture(50000, 10000, 'refund', true);
    const failure = await failCash(f);
    const successor = await dispatchCashRetry(f, failure);
    expect(await f.deliver(successor.refund)).toMatchObject({ status: 'applied' });
    const routeLess = { ...failure, request_id: null, external_reference: null };
    const deliver = (occurredAt: string, identity?: Pick<AlgaPayEventEnvelope, 'event_id' | 'sequence'>) =>
      f.deliver(routeLess, 'succeeded', undefined, false, occurredAt, identity);
    const failurePosting = () => db('algapay_transaction_identities').where({
      tenant: f.tenant, connection_id: f.connectionId, transaction_id: failure.transaction_id,
    }).first();
    const quote = () => db.transaction(trx => inspectAlgaPayAdjustmentSettlements(trx, f.tenant, f.invoiceId));
    await deliver(host.clock.now().toISOString());
    const first = (await failurePosting()).metadata.deferred_refund_success;
    const stale = failedRefundSnapshot(f, failure);
    host.clock.advance(1_000);
    const latest = host.clock.now().toISOString();
    const latestEvent = { event_id: randomUUID(), sequence: ++syntheticSequence };
    expect(await deliver(latest, latestEvent)).toMatchObject({ status: 'ignored' });
    const held = (await failurePosting()).metadata.deferred_refund_success;
    expect(held).toMatchObject({ occurredAt: latest, earlierObservations: [first] });
    await expect(quote()).rejects.toThrow('Reconcile pending AlgaPay refund success evidence.');
    const { snapshot, apply } = failedRefundSnapshot(f, failure);
    const succeeded = {
      ...failedRefundSnapshot(f, successor.refund).snapshot.reversals[0],
      status: 'succeeded', reversal_id: 'retry_success_reversal',
    };
    const original = snapshot.reversals[0];
    await stale.apply({ ...stale.snapshot, reversals: [original, succeeded] });
    await apply({ ...snapshot, reversals: [succeeded] });
    await apply({ ...snapshot, reversals: [{ ...original, external_reference: null }, succeeded] });
    await apply({ ...snapshot, reversals: [{ ...original, request_id: null }, succeeded] });
    expect((await failurePosting()).metadata.deferred_refund_success).toEqual(held);
    await expect(quote()).rejects.toThrow('Reconcile pending AlgaPay refund success evidence.');
    const complete = { ...snapshot, reversals: [original, succeeded] };
    await apply(complete);
    await recordRecoveryEvidence(f, 'successful retry with deferred original', 'after fresh complete snapshot', {
      holdRemains: Boolean((await failurePosting()).metadata.deferred_refund_success),
    });
    expect((await failurePosting()).metadata).not.toHaveProperty('deferred_refund_success');
    const readAttempt = () => f.ledger.attempts().findOne({ attempt_id: f.attempt.attempt_id });
    const resolved = await readAttempt();
    expect(resolved).toMatchObject({ state: 'failed', outcome_evidence: {
      deferred_success_resolutions: [{ conflicting_success: held, snapshot_generated_at: snapshot.generated_at }],
    } });
    await apply(complete);
    expect(await deliver(latest, latestEvent)).toMatchObject({ status: 'ignored' });
    expect(await f.deliver(failure, 'failed')).toMatchObject({ status: 'applied' });
    expect(await f.deliver(successor.refund)).toMatchObject({ status: 'applied' });
    expect(await readAttempt()).toEqual(resolved);
    const [{ state }] = await quote();
    expect(calculateSettlementCapacity(state, 'credit')).toMatchObject({
      maximumGross: 40000, invoice: { reversed: 10000, reserved: 0, issuedCredit: 0 },
    });
    await expectBalances(f, 40000, 10000, 0);
    expect(await f.payments()).toHaveLength(2);
    const effects = await f.effects();
    expect(effects).toEqual(expect.arrayContaining([
      expect.objectContaining({ attempt_id: successor.attempt.attempt_id, effect_kind: 'cash_reversal', amount_minor: '10000' }),
      expect.objectContaining({ attempt_id: successor.attempt.attempt_id, effect_kind: 'consumed_adjustment', amount_minor: '10000' }),
    ]));
    expect(effects).toHaveLength(2);
    expect(refundRequests).toHaveLength(1);
    await recordRecoveryEvidence(f, 'successful retry with deferred original', 'after snapshot and event replay');
  }, 30_000);

  it.each(refundIdentityCases)('T019 resolves a $path identity hold through definitive no-effect snapshot evidence ($mismatch mismatch)', async ({ mismatch, path }) => {
    const f = await adjustmentFixture(50000, 10000, 'split', true);
    const failure = { ...failedRefund(f), transaction_id: numericRefundTransactionId };
    await f.ack(failure);
    expect(await f.deliver(failure, 'failed')).toMatchObject({ status: 'applied' });
    await runAdjustmentCreditWorker(db, f.tenant);
    const retainedCredit = await f.credits();
    await recordRecoveryEvidence(f, `identity no effect ${path} ${mismatch}`, 'definitive failure before identity conflict');
    const discrepancy = await deliverConflictingRefund(f, failure, mismatch, { path });
    if (mismatch === 'transaction') {
      const sameDiscrepancy = await deliverConflictingRefund(f, failure, 'allocation');
      expect(sameDiscrepancy.discrepancy_id).toBe(discrepancy.discrepancy_id);
    }
    if (mismatch === 'transaction-and-amount' || mismatch === 'transaction-and-currency') {
      const unrelated = await adjustmentFixture(50000, 10000, 'refund', { submit: true, scope: f });
      const [{ state }] = await db.transaction(trx =>
        inspectAlgaPayAdjustmentSettlements(trx, unrelated.tenant, unrelated.invoiceId));
      expect(calculateSettlementCapacity(state, 'credit')).toMatchObject({ maximumGross: 40000 });
    }
    const reviewKey = mismatch === 'allocation' ? 'refund_identity:[REDACTED]' : discrepancy.dedupe_key;
    if (mismatch === 'allocation') {
      await db('algapay_reconciliation_discrepancies').where({
        tenant: f.tenant, discrepancy_id: discrepancy.discrepancy_id,
      }).update({ dedupe_key: reviewKey });
    }
    const review = await db.transaction(trx => resolveReconciliationDiscrepancyByDedupeKeyInTx(
      trx, f.tenant, f.connectionId, reviewKey,
      { action: 'staff_resolved', actorId: f.user.user_id, note: 'Reviewed the identity discrepancy' },
      host.clock.now(),
    ));
    expect(review).toMatchObject({ status: 'resolved' });
    await expect(f.deliver(failure, 'failed')).resolves.toMatchObject({ status: 'applied' });
    const refused = { retry: await retry(f), convert: await convert(f), release: await release(f) };
    expect(refused).toMatchObject({
      retry: { code: 'source_unavailable' }, convert: { code: 'source_unavailable' }, release: { code: 'source_unavailable' },
    });
    await expect(db.transaction(trx => inspectAlgaPayAdjustmentSettlements(trx, f.tenant, f.invoiceId)))
      .rejects.toThrow('Reconcile the conflicting AlgaPay refund identity');
    await recordRecoveryEvidence(f, `identity no effect ${path} ${mismatch}`, 'after closure and replay of old failure', refused);

    const { snapshot, apply: repair } = failedRefundSnapshot(f, failure);
    await repair({ ...snapshot, reversals: [] });
    await repair({ ...snapshot, generated_at: failure.created_at });
    await repair({ ...snapshot, reversals: [{ ...snapshot.reversals[0], external_reference: null }] });
    expect(await convert(f)).toMatchObject({ code: 'source_unavailable' });
    await recordRecoveryEvidence(f, `identity no effect ${path} ${mismatch}`, 'after empty snapshot and stale matched failure');
    await repair();
    await repair();
    const confirmed = await db('algapay_reconciliation_discrepancies').where({
      tenant: f.tenant, discrepancy_id: review!.discrepancy_id,
    }).first();
    expect(confirmed.history.map((entry: { action: string }) => entry.action)).toEqual([
      ...Array(mismatch === 'transaction' ? 2 : 1).fill('detected'), 'staff_resolved', 'refund_identity_verified',
    ]);
    const [{ state }] = await db.transaction(trx => inspectAlgaPayAdjustmentSettlements(trx, f.tenant, f.invoiceId));
    expect(calculateSettlementCapacity(state, 'credit')).toMatchObject({
      maximumGross: 35000, invoice: { reversed: 0, reserved: 10000, issuedCredit: 5000 },
    });
    await recordRecoveryEvidence(f, `identity no effect ${path} ${mismatch}`, 'explicit matched failure snapshot');
    const replacement = await convert(f);
    expect(replacement).toMatchObject({ kind: 'conversion_accepted' });
    expect(await convert(f)).toEqual(replacement);
    await runAdjustmentCreditWorker(db, f.tenant);
    await runAdjustmentCreditWorker(db, f.tenant);
    expect(await f.credits()).toEqual(expect.arrayContaining(retainedCredit));
    expect((await f.credits()).map(row => Number(row.remaining_amount)).sort((a, b) => a - b)).toEqual([5000, 10000]);
    expect(await f.payments()).toEqual([f.source]);
    expect(refundRequests).toHaveLength(0);
    expect(await f.cashCommands().whereRaw("payload->>'invoice_id' = ?", [f.invoiceId])).toHaveLength(1);
    await recordRecoveryEvidence(f, `identity no effect ${path} ${mismatch}`, 'after one replacement issuance', replacement);
  }, 30_000);

  async function prepareBlockedRecovery(f: AdjustmentFixture, work: 'cash' | 'credit') {
    if (work === 'cash') {
      expect(await retry(f)).toMatchObject({ kind: 'retry_accepted' });
    }
    const replacement = work === 'credit' ? await convert(f) : null;
    if (replacement) expect(replacement).toMatchObject({ kind: 'conversion_accepted' });
    const claim = replacement ? await claimAdjustmentCreditWork(db, f.tenant) : undefined;
    if (replacement) expect(claim).toBeDefined();
    const registry = createAlgaPaySyncHandlerRegistry();
    registerAlgaPayMoneyPostingHandlers(registry);
    registerAlgaPayRefundHandlers(registry);
    const restarted = makeMoneyEngine({ registry });
    const postsBefore = refundRequests.length;
    return {
      async check() {
        const dispatch = await restarted.dispatchOutbox(f.tenant, f.connectionId);
        const fulfillment = claim ? await fulfillAdjustmentCreditWork(db, claim) : null;
        if (claim && fulfillment === 'unowned') {
          await f.ledger.attempts().update({ attempt_id: claim.attemptId }, { lease_expires_at: new Date(0) });
        }
        const reclaimed = await claimAdjustmentCreditWork(db, f.tenant);
        return { dispatch, fulfillment, reclaimed };
      },
      async verifyBlocked(result: Awaited<ReturnType<typeof this.check>>, additionalQueued = 0) {
        expect.soft(refundRequests).toHaveLength(postsBefore);
        expect.soft(result.dispatch).toMatchObject({ succeeded: 0, deferred: (work === 'cash' ? 1 : 0) + additionalQueued });
        if (claim) expect.soft(result.fulfillment).toBe('unowned');
        expect.soft(result.reclaimed).toBeUndefined();
        expect.soft(await f.credits()).toEqual([]);
        expect.soft(await f.payments()).toEqual([f.source]);
        expect.soft(await f.effects()).toEqual([]);
      },
      async recoverOnce() {
        host.clock.advance(1_000);
        if (work === 'cash') {
          expect(await restarted.dispatchOutbox(f.tenant, f.connectionId)).toMatchObject({ succeeded: 1 });
          await restarted.dispatchOutbox(f.tenant, f.connectionId);
          expect(refundRequests).toHaveLength(postsBefore + 1);
          expect(await f.credits()).toEqual([]);
        } else {
          await runAdjustmentCreditWorker(db, f.tenant);
          await runAdjustmentCreditWorker(db, f.tenant);
          expect(refundRequests).toHaveLength(postsBefore);
          expect((await f.credits()).map(row => Number(row.remaining_amount))).toEqual([10000]);
        }
        expect(await f.payments()).toEqual([f.source]);
      },
    };
  }

  const workerPaths = ['cash', 'credit'] as const;
  const combinedConflicts = [
    'changed transaction and request', 'missing request', 'ambiguous association', 'ambiguous possible payment',
  ] as const;

  it('T019 preserves a verified historical refund on a settlement with a failed adjustment', async () => {
    const f = await adjustmentFixture(50000, 10000, 'refund', true);
    await failCash(f);
    const key = randomUUID();
    const refund = await f.providerRefund({ refundAmount: 5000, idempotencyKey: key });
    const { command } = await syncStore.connectionTransaction(f.tenant, f.connectionId, tx => tx.insertCommand(f.tenant, {
      connectionId: f.connectionId, delegationId: f.delegationId, operation: 'refund.create', idempotencyKey: key,
      payload: {
        version: 1, invoice_id: f.invoiceId, payment_id: refund.payment_id, amount: refund.amount,
        original_transaction_id: refund.original_transaction_id, currency: refund.currency, reason: refund.reason,
        remote_refund_id: refund.refund_id, remote_transaction_id: refund.transaction_id,
        remote_allocation_id: refund.allocation_id, remote_external_reference: refund.external_reference,
        remote_request_id: refund.request_id,
      },
    }));
    await f.cashCommands().where({ command_id: command.command_id }).update({ status: 'succeeded' });
    const success = { ...refund, request_id: null, external_reference: null };
    expect(await f.deliver(success)).toMatchObject({ status: 'applied' });
    expect(await f.deliver(success)).toMatchObject({ status: 'applied' });
    expect((await f.payments()).map(row => Number(row.amount)).sort((a, b) => a - b)).toEqual([-5000, 50000]);
    expect(await f.effects()).toEqual([]);
    expect(await f.credits()).toEqual([]);
    expect(refundRequests).toHaveLength(1);
  }, 30_000);

  it.each(workerPaths.flatMap(work => combinedConflicts.map(identity => ({ work, identity }))))(
    'T019 combined anchors protect $work for $identity',
    async ({ work, identity }) => {
      const f = await adjustmentFixture(50000, 10000, 'refund', true);
      const failure = await failCash(f);
      const possiblePayment = identity === 'ambiguous possible payment';
      const alsoAffected = identity === 'ambiguous association' || possiblePayment
        ? await adjustmentFixture(50000, 10000, 'refund', { submit: true, scope: f }) : null;
      // Creating a settlement polls the connection. Set up the independent
      // invoice before the possible payment so its outcome stays unobserved.
      const independent = await adjustmentFixture(50000, 10000, 'refund', { submit: true, scope: f });
      await independent.commandQuery().update({ next_attempt_at: new Date('2099-01-01') });
      if (possiblePayment) expect(await f.engine.dispatchOutbox(f.tenant, f.connectionId)).toMatchObject({ succeeded: 1 });
      const workers = await prepareBlockedRecovery(f, work);
      const { snapshot, apply } = failedRefundSnapshot(f, failure);
      const observed = {
        ...snapshot.reversals[0], status: 'succeeded',
        transaction_id: 'conflicting_combined_refund_transaction', amount: failure.amount + 100,
        allocation_id: alsoAffected ? 'unrecognized_refund_allocation' : failure.allocation_id,
        request_id: identity === 'missing request' ? null : alsoAffected?.requestId ?? f.requestId,
      };
      if (identity === 'changed transaction and request') {
        expect(await f.deliver({
          ...failure, transaction_id: observed.transaction_id, request_id: 'conflicting_request',
        })).toMatchObject({ status: 'quarantined' });
      } else {
        await apply({ ...snapshot, reversals: [observed] }, vi.fn());
      }
      const reviews = await db('algapay_reconciliation_discrepancies').where({
        tenant: f.tenant, connection_id: f.connectionId, original_transaction_id: failure.original_transaction_id,
      });
      expect.soft(reviews).toHaveLength(1);
      if (alsoAffected) {
        expect.soft(reviews[0]?.history[0].metadata).toMatchObject({ bound_to_failed_refund: false });
        await expect.soft(db.transaction(trx =>
          inspectAlgaPayAdjustmentSettlements(trx, alsoAffected.tenant, alsoAffected.invoiceId)))
          .rejects.toThrow('Reconcile the conflicting AlgaPay refund identity');
      }
      const refused = { retry: await retry(f), convert: await convert(f), release: await release(f) };
      const result = await workers.check();
      await recordRecoveryEvidence(f, `combined anchors ${identity} ${work}`, 'uncertain worker pass', { refused, result });
      await workers.verifyBlocked(result, alsoAffected && !possiblePayment ? 1 : 0);
      if (alsoAffected) {
        if (!possiblePayment) await alsoAffected.commandQuery().update({ next_attempt_at: new Date('2099-01-01') });
        expect(await alsoAffected.credits()).toEqual([]);
        expect(await alsoAffected.effects()).toEqual([]);
        expect(await alsoAffected.payments()).toEqual([alsoAffected.source]);
      }
      expect.soft(refused).toMatchObject({
        retry: { code: 'source_unavailable' }, convert: { code: 'source_unavailable' }, release: { code: 'source_unavailable' },
      });
      await expect(db.transaction(trx => inspectAlgaPayAdjustmentSettlements(trx, independent.tenant, independent.invoiceId)))
        .resolves.toHaveLength(1);
      if (result.dispatch.succeeded || result.fulfillment === 'succeeded') return;

      host.clock.advance(10);
      const fresh = failedRefundSnapshot(f, failure);
      await fresh.apply();
      if (alsoAffected && possiblePayment) {
        expect(await refundIdentityReviews(alsoAffected)()).toMatchObject([{ status: 'open' }]);
        await expect(db.transaction(trx =>
          inspectAlgaPayAdjustmentSettlements(trx, alsoAffected.tenant, alsoAffected.invoiceId)))
          .rejects.toThrow('Reconcile the conflicting AlgaPay refund identity');
        expect(await alsoAffected.effects()).toEqual([]);
        await recordRecoveryEvidence(alsoAffected, 'combined anchors repair', 'possible payment still held');
      }
      if (alsoAffected && !possiblePayment) {
        await recordRecoveryEvidence(alsoAffected, 'combined anchors repair', 'after original definitive failure');
        expect(await alsoAffected.commandQuery().first()).toMatchObject({ attempt_count: 0, status: 'pending' });
        const linked = await refundIdentityReviews(alsoAffected)();
        expect(linked).toMatchObject([{ status: 'resolved', history: [
          { action: 'detected' }, { action: 'refund_identity_verified', metadata: { command_id: f.attempt.command_id } },
        ] }]);
        await expect(db.transaction(trx =>
          inspectAlgaPayAdjustmentSettlements(trx, alsoAffected.tenant, alsoAffected.invoiceId))).resolves.toHaveLength(1);
      }
      await workers.recoverOnce();
      if (alsoAffected && !possiblePayment) {
        const queued = await alsoAffected.commandQuery().first();
        await alsoAffected.commandQuery().update({ next_attempt_at: host.clock.now() });
        const postsBefore = refundRequests.length;
        expect(await f.engine.dispatchOutbox(f.tenant, f.connectionId)).toMatchObject({ succeeded: 1 });
        await f.engine.dispatchOutbox(f.tenant, f.connectionId);
        expect(refundRequests.slice(postsBefore)).toMatchObject([{ key: queued.idempotency_key }]);
        await recordRecoveryEvidence(alsoAffected, 'combined anchors repair', 'after one original queued dispatch');
      }
      await recordRecoveryEvidence(f, `combined anchors ${identity} ${work}`, 'after definitive failure', {
        highWater: fresh.snapshot.high_water_sequence,
      });
    }, 30_000,
  );

  it.each(workerPaths.flatMap(work => [true, false].map(recoverable => ({ work, recoverable }))))(
    'T019 genuine legacy watermark protects $work (inbox sequence recoverable: $recoverable)',
    async ({ work, recoverable }) => {
      const f = await adjustmentFixture(50000, 10000, 'refund', true);
      const failure = await failCash(f);
      const workers = await prepareBlockedRecovery(f, work);
      const conflict = await deliverConflictingRefund(f, failure, 'transaction');
      const legacyHistory = conflict.history.map(({ metadata, ...entry }: typeof conflict.history[number]) => ({
        ...entry, metadata: { event_id: metadata.event_id },
      }));
      const inbox = db('algapay_event_inbox').where({
        tenant: f.tenant, connection_id: f.connectionId, event_id: legacyHistory[0].metadata.event_id,
      });
      const { sequence } = await inbox.clone().first('sequence');
      if (!recoverable) await inbox.delete();
      const review = db('algapay_reconciliation_discrepancies').where({
        tenant: f.tenant, discrepancy_id: conflict.discrepancy_id,
      });
      await review.clone().update({ dedupe_key: `refund_identity:${failure.transaction_id}`, history: JSON.stringify(legacyHistory) });
      const { snapshot, apply } = failedRefundSnapshot(f, failure);
      const stale = { ...snapshot, high_water_sequence: Number(sequence) - 1 };
      await apply(stale);
      const result = await workers.check();
      await recordRecoveryEvidence(f, `legacy watermark ${work} ${recoverable}`, 'after lower watermark', {
        result, sequence: Number(sequence), highWater: stale.high_water_sequence,
      });
      expect.soft(await review.clone().first('status')).toMatchObject({ status: 'open' });
      await workers.verifyBlocked(result);
      if (result.dispatch.succeeded || result.fulfillment === 'succeeded') return;
      await apply(snapshot);
      if (recoverable) {
        expect(await review.clone().first('status')).toMatchObject({ status: 'resolved' });
        await workers.recoverOnce();
      } else {
        expect(await review.clone().first('status')).toMatchObject({ status: 'open' });
        host.clock.advance(1_000);
        await workers.verifyBlocked(await workers.check());
      }
      await recordRecoveryEvidence(f, `legacy watermark ${work} ${recoverable}`, 'after covering watermark', {
        highWater: snapshot.high_water_sequence,
      });
    }, 30_000,
  );

  it('T019 settles a fully routed successor pair during acknowledgment replay', async () => {
    const f = await adjustmentFixture(50000, 10000, 'refund', true);
    await failCash(f);
    expect(await retry(f)).toMatchObject({ kind: 'retry_accepted', attemptNumber: 2 });
    await control('algapay/faults/lost-response/arm', { operation: 'POST /refunds', mode: 'destroy' });
    expect(await f.engine.dispatchOutbox(f.tenant, f.connectionId)).toMatchObject({ retried: 1 });
    const attempt = (await f.ledger.attempts().latest(f.adjustment.adjustment_id, f.leg.leg_id))!;
    const refund = await f.providerRefund({
      idempotencyKey: attempt.attempt_id, initiatorReference: attempt.attempt_id,
    });
    await f.deliver(refund, 'failed');
    await f.deliver(refund);
    const reviews = () => db('algapay_reconciliation_discrepancies').where({
      tenant: f.tenant, connection_id: f.connectionId, original_transaction_id: refund.original_transaction_id,
    });
    const readOpen = () => reviews().where({ status: 'open' });
    const before = await readOpen();
    expect(before).toMatchObject([{
      transaction_id: null, conflict_kind: 'identity', history: expect.arrayContaining([
        expect.objectContaining({ metadata: expect.objectContaining({
          refund_scope_commands: expect.arrayContaining([f.attempt.command_id, attempt.command_id]),
        }) }),
      ]),
    }]);
    expect(await retry(f, attempt)).toMatchObject({ code: 'source_unavailable' });
    expect(await f.payments()).toEqual([f.source]);
    expect(await f.effects()).toEqual([]);

    await f.cashCommands().where({ command_id: attempt.command_id }).update({ next_attempt_at: host.clock.now() });
    expect(await f.engine.dispatchOutbox(f.tenant, f.connectionId)).toMatchObject({ succeeded: 1 });
    expect(refundRequests).toEqual([refundRequests[0], refundRequests[0], refundRequests[0]]);

    await expectOrdinaryLateRefund(f);
    expect(await readOpen()).toMatchObject([{ conflict_kind: 'reversal_mismatch' }]);
    await closeContradictoryRefundReview(f, attempt.attempt_id);
    await expectReconciledOrdinaryRefund(f, 3);
  }, 30_000);

  it.each(['success', 'failure', 'failure with an independent hold'] as const)(
    'T019 resolves a pre-ack successor review only for its verified command (%s)',
    async resolution => {
      const f = await adjustmentFixture(50000, 10000, 'refund', true);
      const original = await failCash(f);
      expect(await retry(f)).toMatchObject({ kind: 'retry_accepted', attemptNumber: 2 });
      await control('algapay/faults/lost-response/arm', { operation: 'POST /refunds', mode: 'destroy' });
      expect(await f.engine.dispatchOutbox(f.tenant, f.connectionId)).toMatchObject({ retried: 1 });
      const attempt = (await f.ledger.attempts().latest(f.adjustment.adjustment_id, f.leg.leg_id))!;
      const refund = await f.providerRefund({
        idempotencyKey: attempt.attempt_id, initiatorReference: attempt.attempt_id,
      });
      await f.deliver(refund, 'failed');
      const successEvent = { event_id: randomUUID(), sequence: ++syntheticSequence };
      const occurredAt = host.clock.now().toISOString();
      const deliverUnrouted = () => f.deliver({ ...refund, request_id: null, external_reference: null },
        'succeeded', undefined, false, occurredAt, successEvent);
      await deliverUnrouted();

      const reviews = () => db('algapay_reconciliation_discrepancies').where({
        tenant: f.tenant, connection_id: f.connectionId, original_transaction_id: refund.original_transaction_id,
      });
      const readOpen = () => reviews().where({ status: 'open' });
      const before = await readOpen();
      expect(before).toMatchObject([{
        transaction_id: null, conflict_kind: 'identity', history: expect.arrayContaining([
          expect.objectContaining({ metadata: expect.objectContaining({
            refund_scope_commands: expect.arrayContaining([f.attempt.command_id, attempt.command_id]),
          }) }),
        ]),
      }]);
      expect(await retry(f, attempt)).toMatchObject({ code: 'source_unavailable' });
      expect(await f.payments()).toEqual([f.source]);
      expect(await f.effects()).toEqual([]);
      await recordRecoveryEvidence(f, `successor pre-ack ${resolution}`, 'before acknowledgment replay');

      await f.cashCommands().where({ command_id: attempt.command_id }).update({ next_attempt_at: host.clock.now() });
      expect(await f.engine.dispatchOutbox(f.tenant, f.connectionId)).toMatchObject({ succeeded: 1 });
      expect(refundRequests).toEqual([refundRequests[0], refundRequests[0], refundRequests[0]]);
      expect(await readOpen()).toMatchObject([{
        discrepancy_id: before[0].discrepancy_id, transaction_id: refund.transaction_id,
      }]);
      expect(await retry(f, attempt)).toMatchObject({ code: 'source_unavailable' });
      expect(await f.payments()).toEqual([f.source]);
      await recordRecoveryEvidence(f, `successor pre-ack ${resolution}`, 'after same-key replay');

      host.clock.advance(100);
      if (resolution === 'success') {
        await f.deliver(refund);
        expect(await readOpen()).toMatchObject([{ conflict_kind: 'reversal_mismatch', transaction_id: refund.transaction_id }]);
        // Restore the stranded identity review left by the previous revision
        // and replay the posted success without producing another reversal.
        await reviews().where({ discrepancy_id: before[0].discrepancy_id }).update({
          status: 'open', resolved_at: null, resolved_by: null, history: JSON.stringify(before[0].history),
        });
        await f.deliver(refund);
        await expectOrdinaryLateRefund(f);
        expect(await readOpen()).toMatchObject([{ conflict_kind: 'reversal_mismatch', transaction_id: refund.transaction_id }]);
        expect(await retry(f, attempt)).toMatchObject({ kind: 'rejected' });
        await f.engine.dispatchOutbox(f.tenant, f.connectionId);
        expect(refundRequests).toHaveLength(3);
      } else {
        const independent = resolution === 'failure with an independent hold'
          ? await deliverConflictingRefund(f, original) : null;
        const { snapshot, apply } = failedRefundSnapshot(f, refund);
        await apply({ ...snapshot, high_water_sequence: successEvent.sequence - 1 });
        expect(await readOpen()).toHaveLength(independent ? 2 : 1);
        expect(await retry(f, attempt)).toMatchObject({ code: 'source_unavailable' });
        expect(refundRequests).toHaveLength(3);
        await recordRecoveryEvidence(f, `successor pre-ack ${resolution}`, 'after stale snapshot', {
          highWaterSequence: successEvent.sequence - 1, successSequence: successEvent.sequence,
        });

        await apply(snapshot);
        await apply(snapshot);
        await deliverUnrouted();
        expect(await readOpen()).toEqual(independent ? [independent] : []);
        if (independent) {
          expect(await retry(f, attempt)).toMatchObject({ code: 'source_unavailable' });
          await recordRecoveryEvidence(f, `successor pre-ack ${resolution}`, 'successor resolved while original hold remains');
          host.clock.advance(100);
          await failedRefundSnapshot(f, original).apply();
        }
        const recovery = await retry(f, attempt);
        expect(recovery).toMatchObject({ kind: 'retry_accepted', attemptNumber: 3 });
        expect(await retry(f, attempt)).toEqual(recovery);
        expect(await f.engine.dispatchOutbox(f.tenant, f.connectionId)).toMatchObject({ succeeded: 1 });
        await f.engine.dispatchOutbox(f.tenant, f.connectionId);
        expect(refundRequests).toHaveLength(4);
        expect(await f.payments()).toEqual([f.source]);
        expect(await f.effects()).toEqual([]);
      }
      expect(await reviews().where({ discrepancy_id: before[0].discrepancy_id }).first())
        .toMatchObject({ status: 'resolved', history: [
          ...before[0].history, expect.objectContaining({
            action: 'refund_identity_verified', metadata: expect.objectContaining({ command_id: attempt.command_id }),
          }),
        ] });
      await recordRecoveryEvidence(f, `successor pre-ack ${resolution}`, 'after definitive evidence');
    }, 30_000,
  );

  it.each((['post-ack', 'failure-first', 'success-first'] as const).flatMap(order =>
    (['failure', 'success'] as const).map(resolution => ({ order, resolution }))))(
    'T019 independent route-less success ($order, resolution: $resolution)',
    async ({ order, resolution }) => {
      const beforeAck = order !== 'post-ack';
      const f = await adjustmentFixture(50000, 10000, 'refund', true);
      if (beforeAck) await control('algapay/faults/lost-response/arm', { operation: 'POST /refunds', mode: 'destroy' });
      expect(await f.engine.dispatchOutbox(f.tenant, f.connectionId)).toMatchObject(beforeAck ? { retried: 1 } : { succeeded: 1 });
      const refund = await f.providerRefund();
      const identity = { event_id: randomUUID(), sequence: ++syntheticSequence };
      const occurredAt = host.clock.now().toISOString();
      const deliver = (observation = identity) => f.deliver({
        ...refund, request_id: null, external_reference: null,
      }, 'succeeded', undefined, false, occurredAt, observation);
      const fail = () => f.deliver(refund, 'failed');
      if (order === 'success-first') {
        await deliver();
      } else {
        await fail();
      }
      const reviews = () => db('algapay_reconciliation_discrepancies').where({
        tenant: f.tenant, connection_id: f.connectionId, original_transaction_id: refund.original_transaction_id,
      });
      expect(await reviews()).toHaveLength(0);
      if (order === 'success-first') {
        await expect(f.deliver(refund, 'failed', undefined, true)).rejects.toThrow('Synthetic refund transaction rollback');
        expect(await reviews()).toHaveLength(0);
        await fail();
      } else {
        await deliver();
      }
      const repeatedBeforeAck = beforeAck && resolution === 'failure';
      if (repeatedBeforeAck) await deliver({ event_id: randomUUID(), sequence: ++syntheticSequence });
      const open = () => reviews().where({ status: 'open' });
      const initial = await open();
      expect.soft(initial).toHaveLength(1);
      await deliver();
      expect(await open()).toEqual(initial);
      expect(await f.payments()).toEqual([f.source]);
      expect(await f.effects()).toEqual([]);
      if (beforeAck) {
        expect.soft(initial[0]).toMatchObject({ transaction_id: null, conflict_kind: 'identity' });
        expect(await convert(f)).toMatchObject({ code: 'source_unavailable' });
        await recordRecoveryEvidence(f, `paired contradiction ${order} ${resolution}`, 'before acknowledgment replay');
        await f.commandQuery().update({ next_attempt_at: host.clock.now() });
        expect(await f.engine.dispatchOutbox(f.tenant, f.connectionId)).toMatchObject({ succeeded: 1 });
      }
      const review = await open().first();
      expect.soft(review?.discrepancy_id).toBe(initial[0]?.discrepancy_id);
      if (beforeAck) {
        expect(refundRequests).toEqual([refundRequests[0], refundRequests[0], refundRequests[0]]);
        expect(await f.cashCommands()).toHaveLength(1);
        expect(await f.ledger.attempts().findOne({ attempt_id: f.attempt.attempt_id })).toMatchObject({
          state: 'failed', outcome_evidence: { status: 'failed', transaction_id: refund.transaction_id },
        });
      }
      await deliver();
      const refused = { retry: await retry(f), convert: await convert(f), release: await release(f) };
      await recordRecoveryEvidence(f, `independent route-less ${order} ${resolution}`, 'after replay', refused);
      expect.soft(await f.payments()).toEqual([f.source]);
      expect.soft(await f.effects()).toEqual([]);
      expect.soft(await open()).toHaveLength(1);
      expect.soft(review?.transaction_id).toBe(refund.transaction_id);
      expect.soft(refused).toMatchObject({
        retry: { code: 'source_unavailable' }, convert: { code: 'source_unavailable' }, release: { code: 'source_unavailable' },
      });
      if (!review || review.conflict_kind !== 'identity') return;
      expect(await reviews().first()).toEqual(review);
      await db.transaction(trx => resolveReconciliationDiscrepancyByDedupeKeyInTx(
        trx, f.tenant, f.connectionId, review.dedupe_key,
        { action: 'staff_resolved', actorId: f.user.user_id, note: 'Acknowledged for investigation' }, host.clock.now(),
      ));
      expect(await release(f)).toMatchObject({ code: 'source_unavailable' });
      expect(await retry(f)).toMatchObject({ code: 'source_unavailable' });
      expect(await convert(f)).toMatchObject({ code: 'source_unavailable' });
      if (resolution === 'success') {
        await f.deliver(refund);
        await f.deliver(refund);
        await expectOrdinaryLateRefund(f);
        expect(await open()).toMatchObject([{ conflict_kind: 'reversal_mismatch' }]);
      } else {
        const { apply, snapshot } = failedRefundSnapshot(f, refund);
        if (repeatedBeforeAck) {
          expect(review.history).toHaveLength(3);
          await apply({ ...snapshot, high_water_sequence: identity.sequence });
          expect(await retry(f)).toMatchObject({ code: 'source_unavailable' });
        }
        await apply();
        expect(await open()).toHaveLength(0);
        expect(await reviews().first()).toMatchObject({ history: [
          ...review.history, { action: 'staff_resolved' }, { action: 'refund_identity_verified' },
        ] });
        await deliver({ event_id: randomUUID(), sequence: ++syntheticSequence });
        expect(await open()).toMatchObject([{ discrepancy_id: review.discrepancy_id }]);
        await apply(snapshot);
        expect(await open()).toHaveLength(1);
        host.clock.advance(10);
        await failedRefundSnapshot(f, refund).apply();
        const postsBeforeRecovery = refundRequests.length;
        expect(await retry(f)).toMatchObject({ kind: 'retry_accepted' });
        expect(await f.engine.dispatchOutbox(f.tenant, f.connectionId)).toMatchObject({ succeeded: 1 });
        await f.engine.dispatchOutbox(f.tenant, f.connectionId);
        expect(refundRequests).toHaveLength(postsBeforeRecovery + 1);
        expect(await f.payments()).toEqual([f.source]);
        expect(await f.effects()).toEqual([]);
      }
      await recordRecoveryEvidence(f, `independent route-less ${order} ${resolution}`, 'after definitive evidence');
    }, 30_000,
  );

  it.each(['missing request', 'ambiguous allocation'] as const)(
    'T019 keeps a snapshot refund with %s quarantined through cash dispatch',
    async identity => {
      const f = await adjustmentFixture(50000, 10000, 'refund', true);
      const failure = await failCash(f);
      const workers = await prepareBlockedRecovery(f, 'cash');
      if (identity === 'ambiguous allocation') {
        const attempt = await f.ledger.attempts().latest(f.adjustment.adjustment_id, f.leg.leg_id);
        const queued = f.cashCommands().where({ command_id: attempt!.command_id });
        const { payload } = await queued.clone().first('payload');
        await queued.update({ payload: { ...payload, remote_allocation_id: failure.allocation_id } });
      }
      const { snapshot, apply } = failedRefundSnapshot(f, failure);
      const observed = {
        ...snapshot.reversals[0], status: 'succeeded', transaction_id: 'conflicting_snapshot_refund_transaction',
        amount: failure.amount + 100, request_id: identity === 'missing request' ? null : f.requestId,
      };
      const report = vi.fn();
      await apply({ ...snapshot, reversals: [observed] }, report);
      const bound = identity === 'missing request';
      const transactionId = bound ? failure.transaction_id : observed.transaction_id;
      expect(report).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ code: 'identity', entityRef: transactionId }));
      expect(await db('algapay_reconciliation_discrepancies').where({
        tenant: f.tenant, connection_id: f.connectionId, conflict_kind: 'identity',
      })).toMatchObject([{
        transaction_id: bound ? transactionId : null, original_transaction_id: failure.original_transaction_id,
        history: [{ metadata: { bound_to_failed_refund: bound, observed_transaction_id: observed.transaction_id } }],
      }]);
      await workers.verifyBlocked(await workers.check());
    }, 30_000,
  );

  it.each(['combined identity', 'route-less transaction-and-amount'] as const)(
    'T019 quarantines a %s mismatch without binding an ambiguous refund command', async mismatch => {
    const f = await adjustmentFixture(50000, 10000, 'refund', true);
    const refund = await failCash(f);
    expect(await retry(f)).toMatchObject({ kind: 'retry_accepted' });
    const successor = await f.ledger.attempts().latest(f.adjustment.adjustment_id, f.leg.leg_id);
    const command = () => f.cashCommands().where({ command_id: successor!.command_id });
    const queued = await command().first();
    await command().update({ payload: { ...queued.payload, remote_refund_id: refund.refund_id } });

    const conflicting = mismatch === 'route-less transaction-and-amount' ? {
      ...refund, transaction_id: 'ambiguous_refund_transaction', amount: refund.amount + 100,
      request_id: null, external_reference: null,
    } : {
      ...refund, transaction_id: 'ambiguous_refund_transaction', allocation_id: 'ambiguous_refund_allocation',
    };
    expect(await f.deliver(conflicting)).toMatchObject({
      status: 'quarantined', discrepancyCode: 'refund_identity_conflict',
    });
    expect(await db('algapay_reconciliation_discrepancies').where({
      tenant: f.tenant, connection_id: f.connectionId, conflict_kind: 'identity',
    })).toMatchObject([{
      transaction_id: null, original_transaction_id: refund.original_transaction_id,
      history: [{ metadata: { bound_to_failed_refund: false, observed_transaction_id: conflicting.transaction_id } }],
    }]);
    const dispatch = await f.engine.dispatchOutbox(f.tenant, f.connectionId);
    expect(refundRequests).toEqual([]);
    expect(dispatch).toMatchObject({ succeeded: 0, deferred: 1 });
    expect(await command().first()).toMatchObject({
      status: 'pending', attempt_count: 0, last_error_code: 'refund_reconciliation_required',
    });
    expect(await f.ledger.attempts().latest(f.adjustment.adjustment_id, f.leg.leg_id)).toEqual(successor);
    expect(await f.payments()).toEqual([f.source]);
    expect(await f.effects()).toEqual([]);
    expect(await f.credits()).toEqual([]);
    expect(refundRequests).toEqual([]);
  }, 30_000);

  it('T019 keeps redacted refund IDs separate within the same connection', async () => {
    const first = await adjustmentFixture(50000, 10000, 'split', true);
    const second = await adjustmentFixture(50000, 10000, 'split', { submit: true, scope: first });
    const firstRefund = { ...failedRefund(first), transaction_id: numericRefundTransactionId, refund_id: 'first_failed_refund' };
    const secondRefund = {
      ...failedRefund(second), transaction_id: '0000000000000002', refund_id: 'second_failed_refund',
      allocation_id: 'second_failed_refund_allocation',
    };
    for (const [fixture, failure] of [[first, firstRefund], [second, secondRefund]] as const) {
      await fixture.ack(failure);
      expect(await fixture.deliver(failure, 'failed')).toMatchObject({ status: 'applied' });
    }
    await runAdjustmentCreditWorker(db, first.tenant);
    expect(await retry(first)).toMatchObject({ kind: 'retry_accepted' });

    const report = async (evidence: Refund) =>
      expect(await first.deliver(evidence)).toMatchObject({ status: 'quarantined' });
    await report({ ...firstRefund, transaction_id: secondRefund.transaction_id });
    await report({ ...firstRefund, transaction_id: secondRefund.transaction_id, allocation_id: secondRefund.allocation_id });
    await report({ ...firstRefund, original_transaction_id: secondRefund.original_transaction_id });
    expect(await retry(first)).toMatchObject({ code: 'source_unavailable' });
    expect(await retry(second)).toMatchObject({ code: 'source_unavailable' });
    const reviews = (f: AdjustmentFixture) => db('algapay_reconciliation_discrepancies').where({
      tenant: f.tenant, connection_id: f.connectionId, original_transaction_id: f.sourceAllocation.transaction_id,
      conflict_kind: 'identity',
    });
    const ambiguousFirst = await reviews(first).whereNull('transaction_id').first();
    const ambiguousSecond = await reviews(second).first();
    expect(ambiguousFirst.history[0].metadata).toMatchObject({
      bound_to_failed_refund: false, observed_transaction_id: '[REDACTED]',
    });
    expect(ambiguousSecond.history[0].metadata).toMatchObject({
      bound_to_failed_refund: false, observed_transaction_id: '[REDACTED]',
    });
    expect(ambiguousFirst.dedupe_key).not.toBe(ambiguousSecond.dedupe_key);
    expect(ambiguousFirst.dedupe_key).not.toContain(firstRefund.transaction_id);
    expect(ambiguousSecond.dedupe_key).not.toContain(secondRefund.transaction_id);
    await recordRecoveryEvidence(first, 'redacted identity isolation', 'first settlement quarantined');
    await recordRecoveryEvidence(second, 'redacted identity isolation', 'second settlement quarantined');

    expect(await first.deliver(firstRefund)).toMatchObject({ status: 'applied' });
    await closeContradictoryRefundReview(first);
    await expectPaidEntitlementCapacity(first);
    expect(await reviews(second).where({ discrepancy_id: ambiguousSecond.discrepancy_id }).first()).toEqual(ambiguousSecond);
    expect(await retry(second)).toMatchObject({ code: 'source_unavailable' });
    expect(await second.payments()).toEqual([second.source]);
    await recordRecoveryEvidence(first, 'redacted identity isolation', 'first original success verified');
    await recordRecoveryEvidence(second, 'redacted identity isolation', 'second still held after first resolution');

    expect(await second.deliver(secondRefund)).toMatchObject({ status: 'applied' });
    await closeContradictoryRefundReview(second);
    await expectPaidEntitlementCapacity(second);
    await recordRecoveryEvidence(second, 'redacted identity isolation', 'second original success verified independently');
    expect(refundRequests).toEqual([]);
    await recordRecoveryEvidence(second, 'redacted identity isolation', 'second original success verified independently');
  }, 30_000);

  it('T019 closure of a refund review cannot send the queued cash retry', async () => {
    const f = await adjustmentFixture(50000, 10000, 'split', true);
    const failure = await f.providerRefund();
    await f.ack(failure);
    expect(await f.deliver(failure, 'failed')).toMatchObject({ status: 'applied' });
    await runAdjustmentCreditWorker(db, f.tenant);
    const independent = await f.credits();
    const queued = await retry(f);
    expect(queued).toMatchObject({ kind: 'retry_accepted', attemptNumber: 2 });
    const successor = await f.ledger.attempts().latest(f.adjustment.adjustment_id, f.leg.leg_id);
    const command = () => f.cashCommands().where({ command_id: successor!.command_id }).first();
    const before = await command();
    await recordRecoveryEvidence(f, 'queued cash', 'before authoritative success');
    expect(await f.deliver(failure)).toMatchObject({ status: 'applied' });
    const retired = await command();
    const stale = await syncStore.connectionTransaction(f.tenant, f.connectionId, tx =>
      tx.updateCommand(f.tenant, f.connectionId, retired.command_id, { status: 'pending' }));
    expect(stale).toEqual(retired);
    await f.engine.dispatchOutbox(f.tenant, f.connectionId);
    expect(await command()).toEqual(retired);
    await recordRecoveryEvidence(f, 'queued cash', 'after worker dispatch while review open');
    await closeContradictoryRefundReview(f);
    expect(await f.deliver(failure)).toMatchObject({ status: 'applied' });
    await f.engine.repairFromSnapshot(f.tenant, f.connectionId);
    await f.engine.repairFromSnapshot(f.tenant, f.connectionId);

    await f.engine.dispatchOutbox(f.tenant, f.connectionId);
    await f.engine.dispatchOutbox(f.tenant, f.connectionId);
    expect(await command()).toMatchObject({
      status: 'failed', last_error_code: 'refund_entitlement_already_paid', attempt_count: 0,
      payload: before.payload, idempotency_key: before.idempotency_key,
    });
    expect((await command()).payload).not.toHaveProperty('remote_refund_id');
    expect(await f.ledger.attempts().latest(f.adjustment.adjustment_id, f.leg.leg_id)).toEqual(successor);
    expect(await retry(f)).toMatchObject({ kind: 'rejected', code: 'ineligible' });
    expect(await f.cashCommands()).toHaveLength(2);
    expect(await f.payments()).toHaveLength(2);
    expect(await command()).toEqual(retired);
    expect(refundRequests.map(request => request.key)).toEqual([f.leg.leg_id]);
    expect(await f.credits()).toEqual(independent);
    await recordRecoveryEvidence(f, 'queued cash', 'after closure, replay and repeated dispatch');
    await expectPaidEntitlementCapacity(f);
  }, 30_000);

  it('T019 closure of a refund review cannot fulfill the queued replacement credit', async () => {
    const f = await adjustmentFixture(50000, 10000, 'split', true);
    const failure = await f.providerRefund();
    await f.ack(failure);
    expect(await f.deliver(failure, 'failed')).toMatchObject({ status: 'applied' });
    const independentClaim = await claimAdjustmentCreditWork(db, f.tenant);
    expect(independentClaim).toMatchObject({ legId: f.creditLeg!.leg_id });
    const converted = await convert(f);
    expect(converted).toMatchObject({ kind: 'conversion_accepted' });
    if (converted.kind !== 'conversion_accepted') throw new Error(JSON.stringify(converted));
    const claim = await claimAdjustmentCreditWork(db, f.tenant);
    expect(claim).toMatchObject({ legId: converted.replacementLegId, attemptId: converted.attemptId });
    await recordRecoveryEvidence(f, 'leased credit', 'before authoritative success');
    expect(await f.deliver(failure)).toMatchObject({ status: 'applied' });
    expect(await fulfillAdjustmentCreditWork(db, claim!)).toBe('unowned');
    await closeContradictoryRefundReview(f);
    expect(await f.deliver(failure)).toMatchObject({ status: 'applied' });
    await f.engine.repairFromSnapshot(f.tenant, f.connectionId);
    await f.engine.repairFromSnapshot(f.tenant, f.connectionId);

    expect(await fulfillAdjustmentCreditWork(db, claim!)).toBe('unowned');
    const replacement = { adjustment_id: f.adjustment.adjustment_id, leg_id: converted.replacementLegId };
    await f.ledger.attempts().update({ ...replacement, attempt_id: converted.attemptId }, { lease_expires_at: new Date(0) });
    const expired = await f.ledger.attempts().latest(replacement.adjustment_id, replacement.leg_id);
    // Put the independently eligible leg behind the expired blocked replacement.
    await f.ledger.attempts().update({ attempt_id: independentClaim!.attemptId }, {
      lease_expires_at: new Date(0), updated_at: new Date(Date.now() + 1000),
    });
    await recordRecoveryEvidence(f, 'leased credit', 'after closure with original leases expired');
    const eligible = await claimAdjustmentCreditWork(db, f.tenant);
    expect(eligible).toMatchObject({ attemptId: independentClaim!.attemptId });
    expect(await fulfillAdjustmentCreditWork(db, eligible!)).toBe('succeeded');
    const completedCredit = await f.credits();
    expect(completedCredit.map(credit => Number(credit.remaining_amount))).toEqual([5000]);
    expect(await claimAdjustmentCreditWork(db, f.tenant)).toBeUndefined();
    await runAdjustmentCreditWorker(db, f.tenant);
    await runAdjustmentCreditWorker(db, f.tenant);
    expect(await f.ledger.attempts().latest(replacement.adjustment_id, replacement.leg_id)).toEqual(expired);
    expect(await f.credits()).toEqual(completedCredit);
    await recordRecoveryEvidence(f, 'leased credit', 'after repeated worker passes');
    await expectPaidEntitlementCapacity(f);
    expect(await f.ledger.effects().findMany(replacement)).toEqual([]);
    expect(await f.ledger.legs().findOne({ leg_id: f.leg.leg_id })).toMatchObject({ state: 'replaced' });
    expect(await f.ledger.attempts().findOne({ attempt_id: f.attempt.attempt_id })).toMatchObject({
      state: 'failed',
      outcome_evidence: { status: 'failed', contradictory_success: { transaction_id: failure.transaction_id } },
    });
    expect(await f.cashCommands()).toHaveLength(1);
    expect(await f.payments()).toHaveLength(2);
  }, 30_000);

  it('T019 retains completed replacement and independent credit through late success', async () => {
    const f = await adjustmentFixture(50000, 10000, 'split', true);
    const failure = await f.providerRefund();
    await f.ack(failure);
    expect(await f.deliver(failure, 'failed')).toMatchObject({ status: 'applied' });
    expect(await convert(f)).toMatchObject({ kind: 'conversion_accepted' });
    await runAdjustmentCreditWorker(db, f.tenant);
    const ids = { adjustment_id: f.adjustment.adjustment_id };
    const issued = await f.credits();
    expect(issued.map(credit => Number(credit.remaining_amount)).sort()).toEqual([10000, 5000]);
    const effects = await f.ledger.effects().findMany(ids);
    await recordRecoveryEvidence(f, 'completed credit', 'before authoritative success');
    expect(await f.deliver(failure)).toMatchObject({ status: 'applied' });
    await closeContradictoryRefundReview(f);
    await f.engine.repairFromSnapshot(f.tenant, f.connectionId);
    await runAdjustmentCreditWorker(db, f.tenant);

    expect(await f.credits()).toEqual(issued);
    expect(await f.ledger.effects().findMany(ids)).toEqual(effects);
    expect(await f.payments()).toHaveLength(2);
    const [{ state }] = await db.transaction(trx => inspectAlgaPayAdjustmentSettlements(trx, f.tenant, f.invoiceId));
    expect(calculateSettlementCapacity(state, 'credit')).toMatchObject({
      maximumGross: 25000, invoice: { reversed: 10000, issuedCredit: 15000, reserved: 0 },
    });
    await recordRecoveryEvidence(f, 'completed credit', 'after closure and replay');
  }, 30_000);

  it('T019 retains exposure for a successor in flight when the original refund succeeds', async () => {
    const f = await adjustmentFixture(50000, 10000, 'split', true);
    const failure = await f.providerRefund();
    await f.ack(failure);
    expect(await f.deliver(failure, 'failed')).toMatchObject({ status: 'applied' });
    await runAdjustmentCreditWorker(db, f.tenant);
    expect(await retry(f)).toMatchObject({ kind: 'retry_accepted', attemptNumber: 2 });

    await control('algapay/faults/lost-response/arm', { operation: 'POST /refunds', mode: 'destroy' });
    expect((await f.engine.dispatchOutbox(f.tenant, f.connectionId)).retried).toBe(1);
    const successor = await f.ledger.attempts().latest(f.adjustment.adjustment_id, f.leg.leg_id);
    expect(successor).toMatchObject({ state: 'unknown', outcome_evidence: null });
    const command = () => f.cashCommands().where({ command_id: successor!.command_id });
    await command().update({ status: 'in_flight', updated_at: new Date(0) });
    const before = await command().first();
    await recordRecoveryEvidence(f, 'uncertain cash', 'after successor transmission with lost response');

    expect(await f.deliver(failure)).toMatchObject({ status: 'applied' });
    await closeContradictoryRefundReview(f);
    await f.engine.dispatchOutbox(f.tenant, f.connectionId);
    await f.engine.dispatchOutbox(f.tenant, f.connectionId);
    const releaseResult = await releaseAlgaPayAdjustmentLeg(db, f.tenant, f.user, {
      adjustmentId: f.adjustment.adjustment_id, legId: f.leg.leg_id, failedAttemptId: successor!.attempt_id,
      resolution: 'Finance requested release of the successor',
    });
    expect(releaseResult).toMatchObject({ code: 'ineligible' });
    expect(await command().first()).toEqual(before);
    expect(await f.ledger.attempts().latest(f.adjustment.adjustment_id, f.leg.leg_id)).toEqual(successor);
    expect(refundRequests).toHaveLength(2);
    expect(await f.payments()).toHaveLength(2);
    const [{ state }] = await db.transaction(trx => inspectAlgaPayAdjustmentSettlements(trx, f.tenant, f.invoiceId));
    expect(calculateSettlementCapacity(state, 'credit')).toMatchObject({
      maximumGross: 25000, invoice: { reversed: 10000, issuedCredit: 5000, reserved: 10000 },
    });
    await recordRecoveryEvidence(f, 'uncertain cash', 'after closure and refused release', releaseResult);
  }, 30_000);

  it.each(['event', 'snapshot'] as const)('T019 replays a corrected %s observation deferred after a wrong allocation', async path => {
    const f = await adjustmentFixture(50000, 10000, 'refund', true);
    const refund = await beginRefundRecovery(f, true);
    await f.deliver({ ...refund, allocation_id: 'wrong_allocation' });
    const verify = definitiveRefund(f, refund, path);
    await verify();
    expect(await f.effects()).toEqual([]);
    await expectRefundRecoveryHeld(f);
    await replayRefundAcknowledgment(f);
    await expectReconciledOrdinaryRefund(f, 3);
    await verify();
    await expectReconciledOrdinaryRefund(f, 3);
  }, 30_000);

  it.each([false, true])('T019 preserves both outcomes from one pre-ack snapshot (success first %s)', async successFirst => {
    const f = await adjustmentFixture(50000, 10000, 'refund', true);
    const refund = await beginRefundRecovery(f, true);
    const { snapshot, apply } = failedRefundSnapshot(f, refund);
    const failed = { ...snapshot.reversals[0], reversal_id: refund.refund_id };
    const succeeded = { ...failed, status: 'succeeded' };
    const reversals = successFirst ? [succeeded, failed] : [failed, succeeded];
    await apply({ ...snapshot, reversals });
    await apply({ ...snapshot, reversals });
    expect(await f.effects()).toEqual([]);

    await replayRefundAcknowledgment(f);
    const open = () => db('algapay_reconciliation_discrepancies').where({
      tenant: f.tenant, connection_id: f.connectionId, invoice_id: f.invoiceId, status: 'open',
    });
    expect(await open()).toMatchObject([{ dedupe_key: `refund_contradictory_success:${f.attempt.attempt_id}` }]);
    await expectBalances(f, 40000, 10000, 0);
    await expectRefundRecoveryHeld(f);
    await apply({ ...snapshot, reversals });
    expect(await open()).toHaveLength(1);
    await closeContradictoryRefundReview(f);
    await expectReconciledOrdinaryRefund(f, 3);
  }, 30_000);

  it.each(['event', 'snapshot'] as const)(
    'T019 verifies pre-ack %s success after an incompatible failure',
    async path => {
      const f = await adjustmentFixture(50000, 10000, 'refund', true);
      const refund = await beginRefundRecovery(f, true);
      await f.deliver({ ...refund, allocation_id: 'wrong_allocation' }, 'failed');
      await definitiveRefund(f, refund, path)();
      expect(await f.effects()).toEqual([]);
      await expectRefundRecoveryHeld(f);
      await replayRefundAcknowledgment(f);
      await expectReconciledOrdinaryRefund(f, 3);
    }, 30_000,
  );

  it('T019 keeps a later incompatible failure held after replaying a pre-ack success snapshot', async () => {
    const f = await adjustmentFixture(50000, 10000, 'refund', true);
    const refund = await beginRefundRecovery(f, true);
    const earlier = definitiveRefund(f, refund, 'snapshot');
    await earlier();
    host.clock.advance(10);
    await f.deliver({ ...refund, allocation_id: 'wrong_allocation' }, 'failed');
    await replayRefundAcknowledgment(f);
    await expectBalances(f, 40000, 10000, 0);
    const openIdentity = () => refundIdentityReviews(f)().where({ status: 'open' });
    const held = await openIdentity();
    expect(held).toHaveLength(1);
    await earlier();
    expect(await openIdentity()).toEqual(held);
    await expectRefundRecoveryHeld(f);
    await definitiveRefund(f, refund, 'snapshot')();
    await expectReconciledOrdinaryRefund(f, 3);
  }, 30_000);

  const overlappingRefunds = (['cross-allocation', 'unknown allocation', 'unknown transaction'] as const)
    .flatMap(mismatch => [false, true].flatMap(secondFirst =>
      (['event', 'snapshot'] as const).map(path => ({ mismatch, secondFirst, path }))));

  it.each(overlappingRefunds)('T019 recovers two lost acknowledgments with $mismatch by $path (second first $secondFirst)', async ({
    mismatch, secondFirst, path,
  }) => {
    const f = await adjustmentFixture(50000, 10000, 'refund', true);
    const other = await f.submitAdjustment();
    const reserved = await f.submitAdjustment();
    const second = () => f.cashCommands().where({ command_id: other.command.command_id });
    const unsent = () => f.cashCommands().where({ command_id: reserved.command.command_id });
    const later = new Date('2099-01-01');
    await second().update({ next_attempt_at: later });
    await unsent().update({ next_attempt_at: later });
    const a = await beginRefundRecovery(f, true);
    const firstRequest = refundRequests[0];
    await f.commandQuery().update({ next_attempt_at: later });
    await second().update({ next_attempt_at: host.clock.now() });
    await control('algapay/faults/lost-response/arm', { operation: 'POST /refunds', mode: 'destroy' });
    expect(await f.engine.dispatchOutbox(f.tenant, f.connectionId)).toMatchObject({ retried: 1 });
    const secondRequest = refundRequests.at(-1);
    const b = await f.providerRefund({ idempotencyKey: other.leg.leg_id, initiatorReference: other.leg.leg_id });
    const reported = mismatch === 'unknown transaction'
      ? { ...a, transaction_id: 'unknown_transaction' }
      : { ...a, allocation_id: mismatch === 'cross-allocation' ? b.allocation_id : 'unknown_allocation' };
    expect(await f.deliver(reported)).toMatchObject({ status: 'ignored' });
    await second().update({ next_attempt_at: later });

    const ordered = secondFirst
      ? [{ query: second, request: secondRequest }, { query: f.commandQuery, request: firstRequest }]
      : [{ query: f.commandQuery, request: firstRequest }, { query: second, request: secondRequest }];
    for (const { query, request } of ordered) {
      const before = refundRequests.length;
      await query().update({ next_attempt_at: host.clock.now() });
      expect(await f.engine.dispatchOutbox(f.tenant, f.connectionId)).toMatchObject({ succeeded: 1 });
      expect(refundRequests.slice(before)).toEqual([request]);
      expect(await f.payments()).toEqual([f.source]);
    }
    const openIdentity = () => refundIdentityReviews(f)().where({ status: 'open' });
    expect(await openIdentity()).toHaveLength(1);
    await unsent().update({ next_attempt_at: host.clock.now() });
    const before = refundRequests.length;
    expect(await f.engine.dispatchOutbox(f.tenant, f.connectionId)).toMatchObject({ deferred: 1 });
    expect(await unsent().first()).toMatchObject({ status: 'pending', attempt_count: 0 });
    expect(refundRequests).toHaveLength(before);

    const archived = () => db('algapay_transaction_identities').where({
      tenant: f.tenant, connection_id: f.connectionId, transaction_id: reported.transaction_id,
    }).first('metadata');
    const { metadata } = await archived();
    expect(metadata.deferred_refund).toBeUndefined();
    expect(metadata.archived_deferred_refunds).toMatchObject([{
      evidence: { transactionId: reported.transaction_id, allocationId: reported.allocation_id },
    }]);

    // With an unrelated ID only A is anchored if B was already acknowledged.
    const orderedProofs = secondFirst && mismatch === 'cross-allocation' ? [a, b] : [b, a];
    const firstProof = definitiveRefund(f, orderedProofs[0], path);
    await firstProof();
    expect(await f.payments()).toHaveLength(2);
    expect(await openIdentity()).toHaveLength(1);
    const lastProof = definitiveRefund(f, orderedProofs[1], path);
    await lastProof();
    expect(await openIdentity()).toEqual([]);
    await firstProof();
    await lastProof();
    expect(await openIdentity()).toEqual([]);
    expect((await archived()).metadata.archived_deferred_refunds).toEqual(metadata.archived_deferred_refunds);
    expect(refundRequests).toHaveLength(before);
    for (const attempt of [f.attempt, other.attempt]) {
      const effects = await f.ledger.effects().findMany({ attempt_id: attempt.attempt_id });
      expect(effects.map(effect => [effect.effect_kind, Number(effect.amount_minor)]).sort()).toEqual([
        ['cash_reversal', 10000], ['consumed_adjustment', 10000],
      ]);
    }
    expect((await f.payments()).map(row => Number(row.amount)).sort((left, right) => left - right))
      .toEqual([-10000, -10000, 50000]);
    await expectBalances(f, 30000, 20000, 0);
  }, 30_000);

  const mismatchFields = {
    allocation_id: 'wrong_allocation',
    request_id: 'wrong_request',
    transaction_id: 'wrong_transaction',
    amount: 10001,
    currency: 'CAD',
    payment_id: 'wrong_payment',
    original_transaction_id: 'wrong_settlement',
  } satisfies Partial<Refund>;
  const evidenceOrders = [false, true].flatMap(lost =>
    (['event', 'snapshot'] as const).flatMap(path =>
      [false, true].map(correctFirst => ({ lost, path, correctFirst }))));

  /** A refund posted from refund.succeeded, then wire snapshots through the validating client. */
  async function eventPostedRefund() {
    const f = await adjustmentFixture(50000, 10000, 'refund', true);
    const refund = await beginRefundRecovery(f, false);
    const beforeEvent = syntheticSequence;
    await f.deliver(refund, 'succeeded');
    const eventSequence = syntheticSequence;
    await expectBalances(f, 40000, 10000, 0);
    const { snapshot } = failedRefundSnapshot(f, refund);
    const corrected = { ...snapshot.reversals[0], status: 'succeeded', reversal_id: 'stable_reversal' };
    const wrong = { ...corrected, transaction_id: 'wrong_transaction', allocation_id: 'wrong_allocation' };
    let page: unknown;
    const engine = makeMoneyEngine({
      isCollectionEnabled: async () => f.flag.collectionEnabled,
      clientFactory: accessToken => new AlgaPayClient({
        environment: 'sandbox', baseUrl: apiBaseUrl, accessToken, clock: () => host.clock.now(),
        fetch: async () => Response.json(page),
      }),
    });
    const repair = async (
      reversals: Array<typeof corrected>, highWaterSequence = ++syntheticSequence, generatedAt?: string,
    ) => {
      host.clock.advance(1000);
      page = { snapshot_id: randomUUID(), generated_at: generatedAt ?? host.clock.now().toISOString(),
        high_water_cursor: 'repair_cursor', high_water_sequence: highWaterSequence, open_payment_requests: [],
        transactions: [], reversals, next_page_token: null, has_more: false };
      await engine.repairFromSnapshot(f.tenant, f.connectionId);
    };
    const repeat = () => engine.repairFromSnapshot(f.tenant, f.connectionId);
    return { f, refund, corrected, wrong, repair, repeat, beforeEvent, eventSequence };
  }

  const paymentAmounts = async (f: AdjustmentFixture) =>
    (await f.payments()).map(row => Number(row.amount)).sort((a, b) => a - b);

  async function expectEventPostedRefundHeld(f: AdjustmentFixture, commandCount = 1) {
    expect(await refundIdentityReviews(f)().where({ status: 'open' })).toHaveLength(1);
    await expectRefundRecoveryHeld(f, commandCount);
    await expect(db.transaction(trx => inspectAlgaPayAdjustmentSettlements(trx, f.tenant, f.invoiceId)))
      .rejects.toThrow(/reconcil/i);
  }

  it.each([
    ['both IDs', {}],
    ['both IDs and amount', { amount: 9000 }],
    ['both IDs and currency', { currency: 'CAD' }],
  ] as const)('T019 event-first refund holds a snapshot row with changed %s and recovers', async (_change, change) => {
    const { f, corrected, wrong, repair, repeat } = await eventPostedRefund();
    const mismatched = { ...wrong, ...change };
    await repair([mismatched]);
    const held = await refundIdentityReviews(f)();
    expect(held).toMatchObject([{ status: 'open', history: [{
      action: 'detected', metadata: { observed_snapshot_reversal_id: corrected.reversal_id },
    }] }]);
    expect(await paymentAmounts(f)).toEqual([-10000, 50000]);
    expect((await f.effects()).filter(effect => effect.effect_kind === 'consumed_adjustment')).toHaveLength(1);
    await expectBalances(f, 40000, 10000, 0);
    await expectEventPostedRefundHeld(f);

    await repair([corrected]);
    const resolved = await refundIdentityReviews(f)();
    expect(resolved).toMatchObject([{
      discrepancy_id: held[0].discrepancy_id, status: 'resolved', history: expect.arrayContaining(held[0].history),
    }]);
    expect(resolved[0].history.at(-1)).toMatchObject({ action: 'refund_identity_verified' });
    await expectReconciledOrdinaryRefund(f, 2);

    await repeat();
    await repair([corrected]);
    expect(await refundIdentityReviews(f)()).toEqual(resolved);
    await expectReconciledOrdinaryRefund(f, 2);
  }, 30_000);

  it.each(['old mismatched', 'corrected'] as const)(
    'T019 event-first refund ignores a redelivered %s snapshot after recovery', async replay => {
      const { f, corrected, wrong, repair, eventSequence } = await eventPostedRefund();
      const oldSequence = eventSequence + 1;
      await repair([wrong], oldSequence);
      syntheticSequence = oldSequence;
      await repair([corrected]);
      const resolved = await refundIdentityReviews(f)();
      expect(resolved).toMatchObject([{ status: 'resolved' }]);
      await repair(replay === 'corrected' ? [corrected] : [wrong], replay === 'corrected' ? undefined : oldSequence);
      expect(await refundIdentityReviews(f)()).toEqual(resolved);
      await expectReconciledOrdinaryRefund(f, 2);
    }, 30_000);

  it.each(['transaction', 'allocation', 'matched first'] as const)(
    'T019 event-first refund records one movement after a %s snapshot', async mode => {
      const { f, corrected, wrong, repair } = await eventPostedRefund();
      if (mode === 'matched first') await repair([corrected]);
      await repair([mode === 'matched first' ? wrong
        : { ...corrected, [`${mode}_id`]: `wrong_${mode}` }]);
      expect(await paymentAmounts(f)).toEqual([-10000, 50000]);
      await expectEventPostedRefundHeld(f);
      await repair([corrected]);
      await expectReconciledOrdinaryRefund(f, 2);
    }, 30_000);

  it.each(['original first', 'distinct first'] as const)(
    'T019 event-first refund posts a distinct refund listed beside it (%s)', async order => {
      const { f, corrected, wrong, repair, repeat } = await eventPostedRefund();
      const distinct = { ...wrong, reversal_id: 'external_reversal' };
      await repair(order === 'original first' ? [corrected, distinct] : [distinct, corrected]);
      expect(await paymentAmounts(f)).toEqual([-10000, -10000, 50000]);
      expect(await refundIdentityReviews(f)()).toEqual([]);
      await repeat();
      expect(await paymentAmounts(f)).toEqual([-10000, -10000, 50000]);
    }, 30_000);

  it.each(['correct first', 'mismatched first'] as const)(
    'T019 event-first refund holds one reversal ID on two rows of a snapshot (%s)', async order => {
      const { f, corrected, wrong, repair } = await eventPostedRefund();
      await repair(order === 'correct first' ? [corrected, wrong] : [wrong, corrected]);
      expect(await paymentAmounts(f)).toEqual([-10000, 50000]);
      await expectEventPostedRefundHeld(f);
      await repair([corrected]);
      await expectReconciledOrdinaryRefund(f, 2);
    }, 30_000);

  it.each(['recoverable', 'unrecoverable'] as const)(
    'T019 event-first refund persisted without a reversal ID is protected (event order %s)', async order => {
      const { f, refund, corrected, wrong, repair, beforeEvent } = await eventPostedRefund();
      const posting = () => db('algapay_transaction_identities').where({
        tenant: f.tenant, connection_id: f.connectionId, transaction_id: refund.transaction_id,
      });
      // The shape written before this check: nothing on the posting or attempt names a reversal.
      expect(Object.keys((await posting().first()).metadata).sort()).toEqual([
        'alga_payment_id', 'algapay_adjustment_leg_id', 'algapay_refund_id', 'original_alga_payment_id',
        'payment_id', 'reason', 'refund_id', 'refund_reason',
      ]);
      expect((await f.ledger.attempts().findOne({ attempt_id: f.attempt.attempt_id }))!.outcome_evidence)
        .toMatchObject({ snapshot_reversal_id: null });
      if (order === 'unrecoverable') await posting().update({ first_event_id: null });
      // An older cut only proves absence when the posting event's order is known.
      await repair([wrong], order === 'unrecoverable' ? beforeEvent : undefined);
      expect(await paymentAmounts(f)).toEqual([-10000, 50000]);
      await expectEventPostedRefundHeld(f);
      await repair([corrected]);
      await expectReconciledOrdinaryRefund(f, 2);
    }, 30_000);

  it.each(['before', 'at'] as const)(
    'T019 event-first refund judges absence only from a snapshot cut %s its event or later', async cut => {
      const { f, wrong, repair, beforeEvent, eventSequence } = await eventPostedRefund();
      // A snapshot is fetched outside the connection lock, so the event can post before it is applied.
      await repair([{ ...wrong, reversal_id: 'external_reversal' }], cut === 'before' ? beforeEvent : eventSequence);
      if (cut === 'before') {
        expect(await paymentAmounts(f)).toEqual([-10000, -10000, 50000]);
        expect(await refundIdentityReviews(f)()).toEqual([]);
      } else {
        expect(await paymentAmounts(f)).toEqual([-10000, 50000]);
        await expectEventPostedRefundHeld(f);
      }
    }, 30_000);

  /** Hold a distinct refund that arrives while the posted original is omitted. */
  async function heldDistinctRefund() {
    const fixture = await eventPostedRefund();
    const distinct = { ...fixture.wrong, reversal_id: 'external_reversal' };
    await fixture.repair([distinct]);
    await expectEventPostedRefundHeld(fixture.f);
    const [held] = await refundIdentityReviews(fixture.f)();
    expect(held.history).toMatchObject([{
      action: 'detected', metadata: { refund_hold_reason: 'unaccounted_refund_posting' },
    }]);
    return { ...fixture, distinct, held };
  }

  async function expectDistinctRefundReleased(
    f: AdjustmentFixture, held: { discrepancy_id: string; history: unknown[] },
  ) {
    const reviews = await refundIdentityReviews(f)();
    expect(reviews).toMatchObject([{
      discrepancy_id: held.discrepancy_id, status: 'resolved', history: expect.arrayContaining(held.history),
    }]);
    expect(reviews[0].history.at(-1)).toMatchObject({
      action: 'refund_identity_verified', metadata: { snapshot_reversal_id: 'external_reversal' },
    });
    expect(await paymentAmounts(f)).toEqual([-10000, -10000, 50000]);
    expect((await f.effects()).filter(effect => effect.effect_kind === 'consumed_adjustment')).toMatchObject([
      { amount_minor: '10000' },
    ]);
    expect(await f.credits()).toEqual(f.originalCredit);
    await expectBalances(f, 30000, 10000, 0, 10000);
    // Only the original dispatch and the fixture's replay of it ever reached the provider.
    expect(refundRequests).toEqual(Array(2).fill(refundRequests[0]));
    const external = (await externalReviews(f)).map(row => row.transaction_id);
    expect(external).toHaveLength(1);
    await expectExternalHold(f, external);
    await expectQuoteRefused(f, OUTSTANDING_REFUSAL);
    return reviews;
  }

  it.each(['original first', 'distinct first'] as const)(
    'T019 event-first release posts a once-held distinct refund (%s)', async order => {
      const { f, corrected, distinct, repair, repeat, held } = await heldDistinctRefund();
      const rows = order === 'original first' ? [corrected, distinct] : [distinct, corrected];
      await repair(rows);
      const resolved = await expectDistinctRefundReleased(f, held);
      await repeat();
      await repair(rows);
      await repair([distinct]);
      expect(await refundIdentityReviews(f)()).toEqual(resolved);
      expect(await paymentAmounts(f)).toEqual([-10000, -10000, 50000]);
    }, 30_000);

  it.each(['original first', 'distinct first'] as const)(
    'T019 event-first release posts nothing for a refund its own event already posted (%s)', async order => {
      const { f, refund, corrected, distinct, repair, repeat, held } = await heldDistinctRefund();
      await f.deliver({
        ...refund, refund_id: 'external_refund', transaction_id: distinct.transaction_id,
        allocation_id: distinct.allocation_id,
      }, 'succeeded');
      expect(await paymentAmounts(f)).toEqual([-10000, -10000, 50000]);
      expect(await refundIdentityReviews(f)().where({ status: 'open' })).toHaveLength(1);
      await repair(order === 'original first' ? [corrected, distinct] : [distinct, corrected]);
      const resolved = await expectDistinctRefundReleased(f, held);
      await repeat();
      expect(await refundIdentityReviews(f)()).toEqual(resolved);
    }, 30_000);

  it('T019 event-first release posts once after Finance closed the hold', async () => {
    const { f, corrected, distinct, repair, repeat, held } = await heldDistinctRefund();
    await closeRefundReview(f, held.dedupe_key);
    await repair([corrected, distinct]);
    const resolved = await expectDistinctRefundReleased(f, held);
    expect(resolved[0].history.map((entry: { action: string }) => entry.action))
      .toEqual(['detected', 'staff_resolved', 'refund_identity_verified']);
    await repeat();
    expect(await refundIdentityReviews(f)()).toEqual(resolved);
    expect(await paymentAmounts(f)).toEqual([-10000, -10000, 50000]);
  }, 30_000);

  it.each(['older', 'equal'] as const)('T019 event-first release ignores an %s snapshot', async age => {
    const { f, corrected, distinct, repair, held, eventSequence } = await heldDistinctRefund();
    const holdSequence = syntheticSequence;
    // The older cut still covers the posting event; the equal cut repeats the hold's time and watermark.
    if (age === 'older') await repair([corrected, distinct], eventSequence);
    else await repair([corrected, distinct], holdSequence, held.history[0].metadata.snapshot_generated_at);
    expect(await paymentAmounts(f)).toEqual([-10000, 50000]);
    await expectEventPostedRefundHeld(f);
    await repair([corrected, distinct]);
    await expectDistinctRefundReleased(f, held);
  }, 30_000);

  it.each(['original first', 'distinct first'] as const)(
    'T019 event-first release refuses one reversal ID on both rows (%s)', async order => {
      const { f, corrected, distinct, repair } = await heldDistinctRefund();
      const reusedRow = { ...corrected, reversal_id: distinct.reversal_id };
      await repair(order === 'original first' ? [reusedRow, distinct] : [distinct, reusedRow]);
      expect(await paymentAmounts(f)).toEqual([-10000, 50000]);
      await expectEventPostedRefundHeld(f);
    }, 30_000);

  it.each(['another cause', 'a changed row'] as const)(
    'T019 event-first release keeps a reversal held after %s', async cause => {
      const { f, corrected, distinct, repair } = await heldDistinctRefund();
      // Another cause: the same reversal ID also arrives on a second, contradictory row.
      if (cause === 'another cause') await repair([corrected, { ...corrected, reversal_id: distinct.reversal_id }, distinct]);
      else await repair([{ ...distinct, amount: 9000 }]);
      const detections = (await refundIdentityReviews(f)())[0].history;
      expect(detections.some((entry: { action: string; metadata?: Record<string, unknown> }) =>
        entry.action === 'detected' && !entry.metadata?.refund_hold_reason)).toBe(true);
      await repair([corrected, distinct]);
      expect(await paymentAmounts(f)).toEqual([-10000, 50000]);
      await expectEventPostedRefundHeld(f);
    }, 30_000);

  it.each(['first held', 'second held', 'both at once', 'both reversed'] as const)(
    'T019 event-first release keeps the shared review until every held refund is released (%s)', async order => {
      const { f, corrected, wrong, distinct, repair, held } = await heldDistinctRefund();
      const second = {
        ...wrong, reversal_id: 'second_external_reversal', transaction_id: 'second_transaction',
        allocation_id: 'second_allocation', amount: 5000,
      };
      await repair([second]);
      expect(await refundIdentityReviews(f)()).toHaveLength(1);
      if (order === 'first held' || order === 'second held') {
        const [now, later] = order === 'first held' ? [distinct, second] : [second, distinct];
        await repair([corrected, now]);
        expect((await f.payments()).map(row => Number(row.amount))).toContain(-now.amount);
        expect(await f.payments()).toHaveLength(3);
        await expectEventPostedRefundHeld(f);
        await repair([corrected, later]);
      } else {
        const rows = [corrected, distinct, second];
        await repair(order === 'both at once' ? rows : [...rows].reverse());
      }
      expect(await paymentAmounts(f)).toEqual([-10000, -10000, -5000, 50000]);
      expect(await refundIdentityReviews(f)()).toMatchObject([{
        discrepancy_id: held.discrepancy_id, status: 'resolved',
      }]);
    }, 30_000);

  it.each(['new row last', 'new row first'] as const)(
    'T019 event-first release keeps a row first held by the releasing snapshot (%s)', async order => {
      const { f, corrected, wrong, distinct, repair } = await heldDistinctRefund();
      // New in this snapshot and contradictory: it shares the original's reversal ID.
      const contradictory = { ...wrong, reversal_id: corrected.reversal_id };
      const rows = [corrected, distinct, contradictory];
      await repair(order === 'new row last' ? rows : [...rows].reverse());
      expect(await paymentAmounts(f)).toEqual([-10000, -10000, 50000]);
      const open = await refundIdentityReviews(f)().where({ status: 'open' });
      expect(open).toHaveLength(1);
      expect(open[0].history.filter((entry: { action: string; metadata?: Record<string, unknown> }) =>
        entry.action === 'detected' && entry.metadata?.observed_snapshot_reversal_id === corrected.reversal_id))
        .toHaveLength(1);
      await repair([corrected]);
      expect(await refundIdentityReviews(f)().where({ status: 'open' })).toEqual([]);
      expect(await paymentAmounts(f)).toEqual([-10000, -10000, 50000]);
    }, 30_000);

  function completeSnapshotRepair(f: AdjustmentFixture) {
    let page: unknown;
    const engine = makeMoneyEngine({
      isCollectionEnabled: async () => f.flag.collectionEnabled,
      clientFactory: accessToken => new AlgaPayClient({
        environment: 'sandbox', baseUrl: apiBaseUrl, accessToken, clock: () => host.clock.now(),
        fetch: async () => Response.json(page),
      }),
    });
    // Pass an earlier cut back in to replay it.
    return async (reversals: unknown[], cut?: { sequence: number; generatedAt: string }) => {
      host.clock.advance(1000);
      const position = cut ?? { sequence: ++syntheticSequence, generatedAt: host.clock.now().toISOString() };
      page = {
        snapshot_id: randomUUID(), generated_at: position.generatedAt, high_water_cursor: 'failed_refund_cursor',
        high_water_sequence: position.sequence, open_payment_requests: [], transactions: [], reversals,
        next_page_token: null, has_more: false,
      };
      await engine.repairFromSnapshot(f.tenant, f.connectionId);
      return position;
    };
  }

  /** Alga's refund fails definitively; `outside` is then refunded in AlgaPay itself. */
  async function failedThenOutsideFixture(amount = 10000) {
    const f = await adjustmentFixture(50000, 10000, 'refund', true);
    const original = await failCash(f);
    const failed = { ...failedRefundSnapshot(f, original).snapshot.reversals[0], reversal_id: 'failed_reversal' };
    const outside = {
      ...failed, status: 'succeeded', reversal_id: 'external_reversal', transaction_id: 'external_transaction',
      allocation_id: 'external_allocation', amount,
    };
    const deliverOutside = (refundId = 'external_refund') => f.deliver({
      ...original, refund_id: refundId, transaction_id: outside.transaction_id,
      allocation_id: outside.allocation_id, amount,
    });
    return { f, original, failed, outside, repair: completeSnapshotRepair(f), deliverOutside };
  }

  const refundReviewTrail = async (f: AdjustmentFixture) => (await refundIdentityReviews(f)()).map(review =>
    [review.status, review.history.map((entry: { action: string }) => entry.action)]);

  const expectQuoteRefused = (f: AdjustmentFixture, message: string) => expect(db.transaction(
    trx => inspectAlgaPayAdjustmentSettlements(trx, f.tenant, f.invoiceId))).rejects.toThrow(message);

  async function expectHeldBesideFailure(f: AdjustmentFixture, posts = 0) {
    expect(await paymentAmounts(f)).toEqual([50000]);
    expect(await f.effects()).toEqual([]);
    expect(await f.credits()).toEqual(f.originalCredit);
    expect(await refundIdentityReviews(f)().where({ status: 'open' })).not.toEqual([]);
    await expectQuoteRefused(f, 'Reconcile the conflicting AlgaPay refund identity before quoting.');
    // The identity review is the visible item; the outside-refund review and hold start with the posting.
    expect(await externalReviews(f)).toEqual([]);
    expect(await hasAlgaPayExternalRefundHold(db, f.tenant, f.invoiceId)).toBe(false);
    expect(refundRequests).toHaveLength(posts);
  }

  /** The fixture's outside row posted, with its own review and hold whenever the flag is on. */
  async function expectRecordedBesideFailure(f: AdjustmentFixture, amounts: number[], posts = 0) {
    expect(await paymentAmounts(f)).toEqual([...amounts.map(amount => -amount), 50000].sort((a, b) => a - b));
    expect(await refundIdentityReviews(f)().where({ status: 'open' })).toEqual([]);
    await expectExternalHold(f, f.flag.collectionEnabled ? ['external_transaction'] : []);
    await expectQuoteRefused(f, f.flag.collectionEnabled ? OUTSTANDING_REFUSAL : UNMATCHED_REFUSAL);
    expect(refundRequests).toHaveLength(posts);
  }

  it.each([
    [10000, 'routed', false, true], [7000, 'routed', false, true], [10000, 'unrouted', false, true],
    [10000, 'event', false, true], [7000, 'event', false, true], [10000, 'routed', true, true],
    [7000, 'routed', true, true], [10000, 'event', true, true],
    [7000, 'routed', false, false], [7000, 'event', false, false], [10000, 'routed', true, false],
  ] as const)('T019 failed refund then an outside refund posts once: %s minor, %s, released first %s, flag %s', async (
    amount, routing, releaseFirst, enabled,
  ) => {
    const { f, failed, outside, repair, deliverOutside } = await failedThenOutsideFixture(amount);
    f.flag.collectionEnabled = enabled;
    if (releaseFirst) expect(await release(f)).toMatchObject({ kind: 'release_accepted' });
    const rows = [failed, routing === 'unrouted' ? { ...outside, request_id: null, external_reference: null } : outside];
    if (routing === 'event') {
      // An event carries no proof about the failed refund, so it waits for a covering snapshot.
      expect(await deliverOutside()).toMatchObject({ status: 'quarantined' });
      await expectHeldBesideFailure(f);
    }
    const cut = await repair(rows);
    const trail = routing === 'event' ? [['resolved', ['detected', 'refund_identity_verified']]] : [];
    const expectRecordedOnce = async () => {
      await expectRecordedBesideFailure(f, [amount]);
      expect(await f.effects()).toEqual([]);
      expect(await f.credits()).toEqual(f.originalCredit);
      expect(await refundReviewTrail(f)).toEqual(trail);
    };
    await expectRecordedOnce();
    await repair(rows, cut);
    await expectRecordedOnce();
    await repair(rows);
    await expectRecordedOnce();
    expect(await db('algapay_event_inbox').where({ tenant: f.tenant, status: 'quarantined' })).toEqual([]);
  }, 40_000);

  it.each(['retry paid', 'converted to credit'] as const)(
    'T019 failed refund already recovered (%s) then an outside refund posts once', async recovered => {
      const { f, original, failed, outside, repair } = await failedThenOutsideFixture(7000);
      const rows: unknown[] = [failed];
      if (recovered === 'retry paid') {
        const { refund } = await dispatchCashRetry(f, original);
        expect(await f.deliver(refund)).toMatchObject({ status: 'applied' });
        rows.push({
          ...failed, status: 'succeeded', reversal_id: 'retry_reversal', transaction_id: refund.transaction_id,
          allocation_id: refund.allocation_id,
        });
      } else {
        expect(await convert(f)).toMatchObject({ kind: 'conversion_accepted' });
        await runAdjustmentCreditWorker(db, f.tenant);
      }
      await repair(rows);
      const before = { payments: await paymentAmounts(f), effects: await f.effects(), credits: await f.credits() };
      const posts = recovered === 'retry paid' ? 1 : 0;
      const cut = await repair([...rows, outside]);
      const expectRecordedOnce = async () => {
        await expectRecordedBesideFailure(f, [...before.payments.filter(value => value < 0).map(value => -value), 7000], posts);
        expect(await f.effects()).toEqual(before.effects);
        expect(await f.credits()).toEqual(before.credits);
        expect(await refundReviewTrail(f)).toEqual([]);
      };
      await expectRecordedOnce();
      await repair([...rows, outside], cut);
      await repair([...rows, outside]);
      await expectRecordedOnce();
    }, 40_000);

  it.each(['routed', 'unrouted'] as const)(
    'T019 failed refund missing from the snapshot holds the %s outside refund until a newer cut lists it', async routing => {
      const fixture = await failedThenOutsideFixture();
      const { f, failed, repair } = fixture;
      const outside = routing === 'unrouted'
        ? { ...fixture.outside, request_id: null, external_reference: null } : fixture.outside;
      // Absence does not prove failure.
      const first = await repair([outside]);
      await expectHeldBesideFailure(f);
      const latest = await repair([outside]);
      await expectHeldBesideFailure(f);
      for (const review of await refundIdentityReviews(f)().where({ status: 'open' })) {
        await closeRefundReview(f, review.dedupe_key);
      }
      // Neither an equal nor a stale cut releases, even though it lists the failure.
      await repair([failed, outside], latest);
      await repair([failed, outside], first);
      expect(await paymentAmounts(f)).toEqual([50000]);
      expect(refundRequests).toEqual([]);

      await repair([failed, outside]);
      await expectRecordedBesideFailure(f, [10000]);
      expect((await refundReviewTrail(f)).map(([status]) => status)).toEqual(['resolved']);
      const history = (await refundIdentityReviews(f)())[0].history.map((entry: { action: string }) => entry.action);
      expect(history).toEqual(expect.arrayContaining(['detected', 'staff_resolved', 'refund_identity_verified']));
    }, 40_000);

  it.each(['reversal', 'transaction', 'allocation'] as const)(
    'T019 failed refund holds a success sharing its %s ID', async shared => {
      const { f, failed, outside, repair } = await failedThenOutsideFixture();
      const field = `${shared}_id` as const;
      const rows = [failed, { ...outside, [field]: failed[field] }];
      await repair(rows);
      await repair(rows);
      expect(await paymentAmounts(f)).toEqual([50000]);
      expect(await f.effects()).toEqual([]);
      await expect(db.transaction(trx => inspectAlgaPayAdjustmentSettlements(trx, f.tenant, f.invoiceId)))
        .rejects.toThrow(/Reconcile/);
      expect(refundRequests).toEqual([]);
    }, 40_000);

  it.each(['failure listed alone first', 'both listed at once'] as const)(
    'T019 failed refund ID on a success with new IDs stays held (%s)', async order => {
      const { f, original, failed, outside, repair, deliverOutside } = await failedThenOutsideFixture();
      expect(await deliverOutside(original.refund_id)).toMatchObject({ status: 'quarantined' });
      // Snapshot rows carry no refund ID, so a clean-looking cut cannot separate the two.
      if (order === 'failure listed alone first') await repair([failed]);
      await repair([failed, outside]);
      await repair([failed, outside]);
      for (const review of await refundIdentityReviews(f)().where({ status: 'open' })) {
        await closeRefundReview(f, review.dedupe_key);
      }
      await repair([failed, outside]);
      expect(await paymentAmounts(f)).toEqual([50000]);
      expect(await f.effects()).toEqual([]);
      await expectQuoteRefused(f, 'Reconcile the conflicting AlgaPay refund identity before quoting.');
      expect(refundRequests).toEqual([]);
    }, 40_000);

  it.each(['failed row', 'failed row route', 'outside row'] as const)('T019 failed refund holds the outside refund after a changed %s', async changed => {
    const { f, failed, outside, repair } = await failedThenOutsideFixture();
    if (changed !== 'outside row') {
      const altered = { ...failed, ...(changed === 'failed row' ? { amount: 9000 } : { request_id: 'another_request' }) };
      await repair([altered, outside]);
      await repair([altered, outside]);
    } else {
      await repair([outside]);
      await repair([failed, { ...outside, amount: 6000 }]);
      await repair([failed, outside]);
    }
    await expectHeldBesideFailure(f);
  }, 40_000);

  it('T019 failed refunds must all be listed before an outside refund is released', async () => {
    const { f, original, failed, outside, repair } = await failedThenOutsideFixture(7000);
    const { refund } = await dispatchCashRetry(f, original);
    expect(await f.deliver(refund, 'failed')).toMatchObject({ status: 'applied' });
    const retried = {
      ...failed, reversal_id: 'failed_retry_reversal', transaction_id: refund.transaction_id,
      allocation_id: refund.allocation_id,
    };
    await repair([failed, outside]);
    await expectHeldBesideFailure(f, 1);
    await repair([retried, outside]);
    await expectHeldBesideFailure(f, 1);
    await repair([failed, retried, outside]);
    await expectRecordedBesideFailure(f, [7000], 1);
    expect(await f.effects()).toEqual([]);
    expect(await f.credits()).toEqual(f.originalCredit);
  }, 40_000);

  it('T019 failed refund does not release an outside refund past an unacknowledged sibling', async () => {
    const { f, failed, outside, repair } = await failedThenOutsideFixture(7000);
    expect(await retry(f)).toMatchObject({ kind: 'retry_accepted' });
    await control('algapay/faults/lost-response/arm', { operation: 'POST /refunds', mode: 'destroy' });
    expect(await f.engine.dispatchOutbox(f.tenant, f.connectionId)).toMatchObject({ retried: 1 });
    await repair([failed, outside]);
    await repair([failed, outside]);
    await expectHeldBesideFailure(f, 1);

    const successor = (await f.ledger.attempts().latest(f.adjustment.adjustment_id, f.leg.leg_id))!;
    const command = () => f.cashCommands().where({ command_id: successor.command_id });
    await command().update({ next_attempt_at: host.clock.now() });
    expect(await f.engine.dispatchOutbox(f.tenant, f.connectionId)).toMatchObject({ succeeded: 1 });
    // Acknowledged but without an outcome, the sibling is still unresolved.
    await repair([failed, outside]);
    await expectHeldBesideFailure(f, 2);

    const { payload } = await command().first();
    const own = {
      ...failed, status: 'succeeded', reversal_id: 'retry_reversal', transaction_id: payload.remote_transaction_id,
      allocation_id: payload.remote_allocation_id,
    };
    await repair([failed, own, outside]);
    await expectRecordedBesideFailure(f, [10000, 7000], 2);
    expect(refundRequests[1]).toEqual(refundRequests[0]);
  }, 40_000);

  it.each(['success pending first', 'outside refund held first'] as const)(
    'T019 failed refund deferred success settles beside a listed outside refund only on a covering cut (%s)', async order => {
      const { f, original, failed, outside, repair } = await failedThenOutsideFixture(7000);
      const earlier = { sequence: syntheticSequence, generatedAt: host.clock.now().toISOString() };
      if (order === 'outside refund held first') await repair([outside]);
      expect(await f.deliver({ ...original, request_id: null, external_reference: null } as never))
        .toEqual({ status: 'ignored' });
      const pending = async () => (await db('algapay_transaction_identities')
        .where({ tenant: f.tenant, transaction_id: original.transaction_id }).first()).metadata.deferred_refund_success;
      const expectStillHeld = async () => {
        expect(await pending()).toBeDefined();
        expect(await paymentAmounts(f)).toEqual([50000]);
        await expectQuoteRefused(f, 'Reconcile pending AlgaPay refund success evidence.');
      };
      // Neither a stale cut nor one without the failed refund's route settles the contradiction.
      await repair([failed, outside], earlier);
      await expectStillHeld();
      const routeless = await repair([{ ...failed, request_id: null, external_reference: null }, outside]);
      await expectStillHeld();
      // Nor does a cut equal to the one that already held the outside refund.
      await repair([failed, outside], routeless);
      await expectStillHeld();

      await repair([failed, outside]);
      expect(await pending()).toBeUndefined();
      await expectRecordedBesideFailure(f, [7000]);
      expect(await f.effects()).toEqual([]);
      expect(await f.credits()).toEqual(f.originalCredit);
      await repair([failed, outside]);
      await expectRecordedBesideFailure(f, [7000]);
    }, 40_000);

  const lateSuccessRow = <Row extends object>(failed: Row) =>
    ({ ...failed, status: 'succeeded', reversal_id: 'late_reversal' });

  const contradictoryReviews = (f: AdjustmentFixture) => db('algapay_reconciliation_discrepancies')
    .where({ tenant: f.tenant, dedupe_key: `refund_contradictory_success:${f.attempt.attempt_id}` }).select('status');

  it.each([
    ['snapshot', 'event'], ['snapshot', 'snapshot'], ['event', 'event'], ['event', 'snapshot'],
  ] as const)('T019 outside refund held by %s posts after the failed refund succeeds late by %s', async (
    outsideBy, lateBy,
  ) => {
    const { f, original, failed, outside, repair, deliverOutside } = await failedThenOutsideFixture(7000);
    if (outsideBy === 'event') await deliverOutside();
    else await repair([outside]);
    await expectHeldBesideFailure(f);
    const late = lateSuccessRow(failed);
    if (lateBy === 'event') expect(await f.deliver(original)).toMatchObject({ status: 'applied' });
    await repair([late, outside]);
    const expectBothOnce = async () => {
      // Both movements are recorded; the late-payment review still blocks new quotes.
      await expectRecordedBesideFailure(f, [10000, 7000]);
      // The late success consumes its own correction; the outside refund adds none.
      expect((await f.effects()).map(effect => [effect.effect_kind, effect.amount_minor]))
        .toEqual([['consumed_adjustment', '10000']]);
      expect(await f.credits()).toEqual(f.originalCredit);
      expect(await contradictoryReviews(f)).toEqual([{ status: 'open' }]);
    };
    await expectBothOnce();
    await repair([late, outside]);
    await expectBothOnce();
  }, 40_000);

  it('T019 outside refund by event after a late success waits for a snapshot that lists it', async () => {
    const { f, original, failed, outside, repair, deliverOutside } = await failedThenOutsideFixture(7000);
    expect(await f.deliver(original)).toMatchObject({ status: 'applied' });
    expect(await deliverOutside()).toMatchObject({ status: 'quarantined' });
    expect(await paymentAmounts(f)).toEqual([-10000, 50000]);
    await repair([outside]);
    expect(await paymentAmounts(f)).toEqual([-10000, 50000]);
    await repair([lateSuccessRow(failed), outside]);
    await expectRecordedBesideFailure(f, [10000, 7000]);
  }, 40_000);

  it.each(['reversal', 'transaction', 'allocation'] as const)(
    'T019 outside refund sharing the late success %s ID stays held', async shared => {
      const { f, original, failed, outside, repair } = await failedThenOutsideFixture(7000);
      const late = lateSuccessRow(failed);
      const field = `${shared}_id` as const;
      const row = { ...outside, [field]: late[field] };
      await repair([row]);
      await f.deliver(original);
      await repair([late, row]);
      await repair([late, row]);
      expect(await paymentAmounts(f)).toEqual([-10000, 50000]);
      await expect(db.transaction(trx => inspectAlgaPayAdjustmentSettlements(trx, f.tenant, f.invoiceId)))
        .rejects.toThrow(/Reconcile/);
    }, 40_000);

  it.each(['before', 'after'] as const)(
    'T019 outside refund reported under the refund ID %s its late success stays held', async when => {
      const { f, original, failed, outside, repair, deliverOutside } = await failedThenOutsideFixture(7000);
      if (when === 'before') await deliverOutside(original.refund_id);
      expect(await f.deliver(original)).toMatchObject({ status: 'applied' });
      if (when === 'after') await deliverOutside(original.refund_id);
      const late = lateSuccessRow(failed);
      await repair([late, outside]);
      await repair([late, outside]);
      expect(await paymentAmounts(f)).toEqual([-10000, 50000]);
      await expectQuoteRefused(f, 'Reconcile the conflicting AlgaPay refund identity before quoting.');
      expect(refundRequests).toEqual([]);
    }, 40_000);

  const mismatchReviews = (f: AdjustmentFixture) => db('algapay_reconciliation_discrepancies')
    .where({ tenant: f.tenant, conflict_kind: 'reversal_mismatch' })
    .where('dedupe_key', 'like', 'reversal_mismatch:%');

  it.each(['event', 'snapshot'] as const)(
    'T019 full amount late success by %s raises no reversal mismatch or outside refund review', async path => {
      const f = await adjustmentFixture(50000, 50000, 'refund', true);
      const original = await failCash(f);
      if (path === 'event') expect(await f.deliver(original)).toMatchObject({ status: 'applied' });
      const repair = completeSnapshotRepair(f);
      await repair([lateSuccessRow(failedRefundSnapshot(f, original).snapshot.reversals[0])]);
      expect(await paymentAmounts(f)).toEqual([-50000, 50000]);
      expect(await contradictoryReviews(f)).toEqual([{ status: 'open' }]);
      expect(await mismatchReviews(f)).toEqual([]);
      expect(await externalReviews(f)).toEqual([]);
    }, 40_000);

  it('T019 outside refund after a released failed refund raises no reversal mismatch', async () => {
    const { f, failed, outside, repair } = await failedThenOutsideFixture(50000);
    expect(await release(f)).toMatchObject({ kind: 'release_accepted' });
    await repair([failed, outside]);
    await expectRecordedBesideFailure(f, [50000]);
    expect(await mismatchReviews(f)).toEqual([]);
  }, 40_000);

  it('T019 outside refund for the remainder after a late success raises no reversal mismatch', async () => {
    const { f, original, failed, outside, repair } = await failedThenOutsideFixture(40000);
    expect(await f.deliver(original)).toMatchObject({ status: 'applied' });
    await repair([lateSuccessRow(failed), outside]);
    await expectRecordedBesideFailure(f, [10000, 40000]);
    expect(await mismatchReviews(f)).toEqual([]);
  }, 40_000);

  it.each(['unissued', 'issued', 'retry sent'] as const)(
    'T019 full amount late success counts a replacement only while it is still owed (%s)', async replacement => {
      const f = await adjustmentFixture(50000, 50000, 'refund', true);
      const original = await failCash(f);
      if (replacement === 'retry sent') await dispatchCashRetry(f, original);
      else {
        expect(await convert(f)).toMatchObject({ kind: 'conversion_accepted' });
        if (replacement === 'issued') await runAdjustmentCreditWorker(db, f.tenant);
      }
      expect(await f.deliver(original)).toMatchObject({ status: 'applied' });
      expect(await contradictoryReviews(f)).toEqual([{ status: 'open' }]);
      // Issued credit, or a successor AlgaPay may still pay, is a second claim on the same money.
      expect((await mismatchReviews(f)).map(row => Number(row.actual_amount_minor)))
        .toEqual(replacement === 'unissued' ? [] : [100000]);
      expect(await externalReviews(f)).toEqual([]);
    }, 40_000);

  it('T019 resolving the outside refund review leaves the identity review open, and replay keeps both', async () => {
    const { f, failed, outside, repair } = await failedThenOutsideFixture(7000);
    await repair([failed, outside]);
    // A second row reusing the outside reversal ID is contradictory evidence of its own.
    const reused = { ...outside, transaction_id: 'reused_transaction', allocation_id: 'reused_allocation' };
    await repair([failed, outside, reused]);
    const identity = () => refundIdentityReviews(f)().where({ status: 'open' });
    const held = await identity();
    expect(held).toHaveLength(1);
    await expectExternalHold(f, [outside.transaction_id]);

    await resolveExternalReview(f, outside.transaction_id);
    await expectExternalHold(f, [], [outside.transaction_id]);
    expect(await identity()).toEqual(held);
    await repair([failed, outside, reused]);
    await repair([failed, outside]);
    await expectExternalHold(f, [], [outside.transaction_id]);
    expect((await identity()).map(row => row.discrepancy_id)).toEqual([held[0].discrepancy_id]);
    expect(await paymentAmounts(f)).toEqual([-7000, 50000]);
    expect(refundRequests).toEqual([]);
  }, 40_000);

  it('T019 closing the identity review keeps the outside refund held through replay', async () => {
    const { f, failed, outside, repair } = await failedThenOutsideFixture(7000);
    await repair([failed, outside]);
    await repair([failed, outside, { ...outside, transaction_id: 'reused_transaction', allocation_id: 'reused_allocation' }]);
    for (const review of await refundIdentityReviews(f)().where({ status: 'open' })) {
      await closeRefundReview(f, review.dedupe_key);
    }
    await expectExternalHold(f, [outside.transaction_id]);
    const external = await externalReviews(f);
    await repair([failed, outside]);
    await repair([outside, failed]);
    expect(await externalReviews(f)).toEqual(external);
    await expectExternalHold(f, [outside.transaction_id]);
    expect(await paymentAmounts(f)).toEqual([-7000, 50000]);
  }, 40_000);

  it('T019 outside refund and late payment reviews resolve independently', async () => {
    const { f, original, failed, outside, repair } = await failedThenOutsideFixture(7000);
    await repair([outside]);
    expect(await f.deliver(original)).toMatchObject({ status: 'applied' });
    await repair([lateSuccessRow(failed), outside]);
    await expectExternalHold(f, [outside.transaction_id]);

    await resolveExternalReview(f, outside.transaction_id);
    await expectExternalHold(f, [], [outside.transaction_id]);
    expect(await contradictoryReviews(f)).toEqual([{ status: 'open' }]);
    await closeRefundReview(f, `refund_contradictory_success:${f.attempt.attempt_id}`);
    await repair([lateSuccessRow(failed), outside]);
    await expectExternalHold(f, [], [outside.transaction_id]);
    expect(await paymentAmounts(f)).toEqual([-10000, -7000, 50000]);
  }, 40_000);

  it.each(['event', 'snapshot'] as const)(
    'T019 outside refund by %s is not posted when its review cannot be written', async path => {
      const f = await settledInvoice(50000);
      const refund = await makeClientFactory()(f.accessToken, { writerGeneration: 1 }).createRefund(
        { payment_id: f.payment.payment_id, amount: 7000, currency: 'USD', reason: 'Issued outside Alga' },
        { idempotencyKey: randomUUID() },
      );
      const payments = async () => (await db('invoice_payments').where({ tenant: f.tenant, invoice_id: f.invoiceId }))
        .map(row => Number(row.amount)).sort((a, b) => a - b);
      const post = () => path === 'event'
        ? f.engine.pollEvents(f.tenant, f.connectionId) : f.engine.repairFromSnapshot(f.tenant, f.connectionId);
      await db.raw(`
        create function s16_refuse_external_review() returns trigger language plpgsql as $$
        begin
          if starts_with(new.dedupe_key, 'external_refund:') then raise exception 'synthetic review failure'; end if;
          return new;
        end $$
      `);
      await db.raw(`create trigger s16_refuse_external_review before insert on algapay_reconciliation_discrepancies
        for each row execute function s16_refuse_external_review()`);
      try {
        await post().catch(() => undefined);
        expect(await payments()).toEqual([50000]);
        expect(await db('algapay_transaction_identities')
          .where({ tenant: f.tenant, transaction_id: refund.transaction_id })).toEqual([]);
        expect(await externalReviews(f)).toEqual([]);
      } finally {
        await db.raw('drop trigger s16_refuse_external_review on algapay_reconciliation_discrepancies');
        await db.raw('drop function s16_refuse_external_review()');
      }
      await f.engine.repairFromSnapshot(f.tenant, f.connectionId);
      expect(await payments()).toEqual([-7000, 50000]);
      await expectExternalHold(f, [refund.transaction_id]);
    }, 40_000);

  it.each(['unknown first', 'unknown last'] as const)(
    'T019 event-first sibling refunds hold while one is unaccounted (%s)', async order => {
      const { f, refund, corrected, wrong, repair, repeat } = await eventPostedRefund();
      const sibling = await f.submitAdjustment();
      expect(await f.engine.dispatchOutbox(f.tenant, f.connectionId)).toMatchObject({ succeeded: 1 });
      const { payload } = await f.cashCommands().where({ command_id: sibling.attempt.command_id }).first();
      await f.deliver({
        ...refund, refund_id: payload.remote_refund_id, transaction_id: payload.remote_transaction_id,
        allocation_id: payload.remote_allocation_id,
      }, 'succeeded');
      const second = {
        ...corrected, reversal_id: 'second_reversal',
        transaction_id: payload.remote_transaction_id, allocation_id: payload.remote_allocation_id,
      };
      const unknown = { ...wrong, reversal_id: second.reversal_id };
      await repair(order === 'unknown first' ? [unknown, corrected] : [corrected, unknown]);
      expect(await paymentAmounts(f)).toEqual([-10000, -10000, 50000]);
      await expectBalances(f, 30000, 20000, 0);
      await expectEventPostedRefundHeld(f, 2);

      await repair(order === 'unknown first' ? [second, corrected] : [corrected, second]);
      const resolved = await refundIdentityReviews(f)();
      expect(resolved).toMatchObject([{ status: 'resolved' }]);
      await repeat();
      expect(await refundIdentityReviews(f)()).toEqual(resolved);
      expect(await paymentAmounts(f)).toEqual([-10000, -10000, 50000]);
      await expectBalances(f, 30000, 20000, 0);
      expect(refundRequests).toHaveLength(3);
    }, 30_000);

  /** A $100 Alga refund, and a separate refund on the same payment made outside Alga. */
  async function outsideRefundFixture(
    lost: boolean, amount = 10000, routing: 'routed' | 'unrouted' = 'routed', mode: 'refund' | 'repayment' = 'refund',
  ) {
    const f = await adjustmentFixture(50000, 10000, mode, true);
    const refund = await beginRefundRecovery(f, lost);
    const { snapshot } = failedRefundSnapshot(f, refund);
    const own = {
      ...snapshot.reversals[0], status: 'succeeded', reversal_id: 'own_reversal',
      // A repayment request is published under an opaque reference, not the invoice ID.
      ...(mode === 'repayment' ? { external_reference: refund.external_reference } : {}),
    };
    const outside = {
      ...own, reversal_id: 'external_reversal', transaction_id: 'external_transaction',
      allocation_id: 'external_allocation', amount,
      ...(routing === 'unrouted' ? { request_id: null, external_reference: null } : {}),
    };
    let page: unknown;
    const engine = makeMoneyEngine({
      isCollectionEnabled: async () => f.flag.collectionEnabled,
      ...(mode === 'repayment' ? { externalReferenceResolver: createAlgaPayExternalReferenceResolver(CONFIG) } : {}),
      clientFactory: accessToken => new AlgaPayClient({
        environment: 'sandbox', baseUrl: apiBaseUrl, accessToken, clock: () => host.clock.now(),
        fetch: async () => Response.json(page),
      }),
    });
    const repair = async (reversals: unknown[], sequence?: number, generatedAt?: string) => {
      host.clock.advance(1000);
      page = {
        snapshot_id: randomUUID(), generated_at: generatedAt ?? host.clock.now().toISOString(),
        high_water_cursor: 'outside_refund_cursor', high_water_sequence: sequence ?? ++syntheticSequence,
        open_payment_requests: [], transactions: [], reversals, next_page_token: null, has_more: false,
      };
      await engine.repairFromSnapshot(f.tenant, f.connectionId);
    };
    const event = { event_id: randomUUID(), sequence: 0 };
    const deliverOutside = async () => {
      event.sequence = ++syntheticSequence;
      const occurredAt = host.clock.now().toISOString();
      await f.deliver({
        ...refund, refund_id: 'external_refund', transaction_id: outside.transaction_id,
        allocation_id: outside.allocation_id, amount,
      }, 'succeeded', undefined, false, occurredAt, event);
      return occurredAt;
    };
    const acknowledge = async () => {
      await f.commandQuery().update({ next_attempt_at: host.clock.now() });
      expect(await f.engine.dispatchOutbox(f.tenant, f.connectionId)).toMatchObject({ succeeded: 1 });
    };
    return { f, own, outside, repair, deliverOutside, acknowledge, event };
  }

  const OUTSTANDING_REFUSAL = 'Resolve the outstanding AlgaPay financial discrepancy before quoting.';
  const UNMATCHED_REFUSAL = 'Classify the unmatched external refund before quoting a new adjustment.';

  async function expectOutsideRefundRecorded(
    { f, outside }: Awaited<ReturnType<typeof outsideRefundFixture>>, lost: boolean,
  ) {
    expect(await paymentAmounts(f)).toEqual([-10000, -outside.amount, 50000].sort((a, b) => a - b));
    expect((await f.effects()).filter(effect => effect.effect_kind === 'consumed_adjustment')).toMatchObject([
      { amount_minor: '10000' },
    ]);
    expect(await f.credits()).toEqual(f.originalCredit);
    await expectBalances(f, 40000 - outside.amount, 10000, 0, outside.amount);
    expect(await refundIdentityReviews(f)().where({ status: 'open' })).toEqual([]);
    expect(await db('algapay_transaction_identities')
      .where({ tenant: f.tenant, transaction_kind: 'refund_awaiting_identity' })
      .whereRaw("metadata->'deferred_refund' IS NOT NULL")).toEqual([]);
    // The dispatch, the fixture's same-key provider read and, after a lost response, the replay.
    expect(refundRequests).toEqual(Array(lost ? 3 : 2).fill(refundRequests[0]));
    await expectExternalHold(f, f.flag.collectionEnabled ? [outside.transaction_id] : []);
    await expectQuoteRefused(f, f.flag.collectionEnabled ? OUTSTANDING_REFUSAL : UNMATCHED_REFUSAL);
  }

  async function expectOutsideRefundUnchanged(
    fixture: Awaited<ReturnType<typeof outsideRefundFixture>>, lost: boolean,
  ) {
    const { f, own, outside, repair } = fixture;
    const reviews = await refundIdentityReviews(f)();
    const payments = await f.payments();
    await repair([own, outside]);
    await repair([outside, own]);
    expect(await refundIdentityReviews(f)()).toEqual(reviews);
    expect(await f.payments()).toEqual(payments);
    await expectOutsideRefundRecorded(fixture, lost);
  }

  it.each([
    ['acknowledged', 10000, 'routed'], ['lost', 10000, 'routed'], ['lost', 7000, 'routed'],
    ['lost', 10000, 'event'], ['lost', 7000, 'event'], ['acknowledged', 10000, 'event'],
    ['lost', 10000, 'unrouted'], ['lost', 7000, 'unrouted'], ['acknowledged', 7000, 'unrouted'],
    ['acknowledged', 7000, 'routed', false], ['lost', 7000, 'routed', false], ['lost', 7000, 'event', false],
  ] as const)('T019 outside refund posts once: %s response, %s minor, %s, flag %s', async (
    response, amount, routing, enabled = true,
  ) => {
    const lost = response === 'lost';
    const fixture = await outsideRefundFixture(lost, amount, routing === 'unrouted' ? 'unrouted' : 'routed');
    const { f, own, outside, repair, deliverOutside, acknowledge, event } = fixture;
    f.flag.collectionEnabled = enabled;
    if (routing === 'event') await deliverOutside();
    else await repair([own, outside]);
    const held = await refundIdentityReviews(f)();
    if (lost) {
      expect(await paymentAmounts(f)).toEqual([50000]);
      await expectRefundRecoveryHeld(f);
      await acknowledge();
      // Replaying our own command never posts the other refund.
      expect((await f.payments()).length).toBeLessThanOrEqual(2);
    }
    await repair([own, outside]);
    await expectOutsideRefundRecorded(fixture, lost);
    for (const review of held) {
      expect((await refundIdentityReviews(f)().where({ discrepancy_id: review.discrepancy_id }).first()))
        .toMatchObject({ status: 'resolved', history: expect.arrayContaining(review.history) });
    }
    if (routing === 'event') {
      expect(await db('algapay_event_inbox').where({ tenant: f.tenant, event_id: event.event_id }).first('status'))
        .toEqual({ status: 'applied' });
    }
    await expectOutsideRefundUnchanged(fixture, lost);
  }, 40_000);

  it.each([
    ['acknowledged', 'own first'], ['acknowledged', 'outside first'],
    ['lost', 'own first'], ['lost', 'outside first'],
  ] as const)('T019 outside refund posts once whatever the row order: %s response, %s', async (response, order) => {
    const lost = response === 'lost';
    const fixture = await outsideRefundFixture(lost, 7000);
    const { f, own, outside, repair, acknowledge } = fixture;
    const rows = order === 'own first' ? [own, outside] : [outside, own];
    await repair(rows);
    if (lost) {
      await acknowledge();
      await repair(rows);
    } else {
      // Nothing was ever uncertain about this row, so no review opens in either order.
      expect(await refundIdentityReviews(f)()).toEqual([]);
    }
    await expectOutsideRefundRecorded(fixture, lost);
    await expectOutsideRefundUnchanged(fixture, lost);
  }, 40_000);

  it.each([
    ['routed', 7000], ['unrouted', 10000], ['event', 7000],
  ] as const)('T019 outside refund releases after Finance closed the %s hold', async (routing, amount) => {
    const fixture = await outsideRefundFixture(true, amount, routing === 'unrouted' ? 'unrouted' : 'routed');
    const { f, own, outside, repair, deliverOutside, acknowledge } = fixture;
    if (routing === 'event') await deliverOutside();
    else await repair([own, outside]);
    await acknowledge();
    const held = await refundIdentityReviews(f)().where({ status: 'open' });
    expect(held).toHaveLength(1);
    await closeRefundReview(f, held[0].dedupe_key);
    await repair([own, outside]);
    await expectOutsideRefundRecorded(fixture, true);
    const [resolved] = await refundIdentityReviews(f)().where({ discrepancy_id: held[0].discrepancy_id });
    expect(resolved.history.slice(0, held[0].history.length)).toEqual(held[0].history);
    expect(resolved.history.map((entry: { action: string }) => entry.action))
      .toEqual(expect.arrayContaining(['staff_resolved', 'refund_identity_verified']));
    await expectOutsideRefundUnchanged(fixture, true);
  }, 40_000);

  it.each(['changed row', 'reused reversal ID', 'older snapshot', 'equal snapshot', 'omitted refund']
    .flatMap(cause => [['snapshot', cause], ['event', cause]]))(
    'T019 outside refund held by a %s stays held after a %s', async (source, cause) => {
      const fixture = await outsideRefundFixture(true, 7000);
      const { f, own, outside, repair, deliverOutside, acknowledge, event } = fixture;
      let heldSequence: number;
      let heldAt: string;
      if (source === 'event') {
        heldAt = await deliverOutside();
        heldSequence = event.sequence;
      } else {
        await repair([own, outside]);
        const [review] = await refundIdentityReviews(f)();
        heldSequence = syntheticSequence;
        heldAt = review.history[0].metadata.snapshot_generated_at;
      }
      await acknowledge();
      // Our own refund posts from its row, whether or not the replay already had it.
      if (cause === 'changed row') await repair([own, { ...outside, amount: 6000 }]);
      else if (cause === 'reused reversal ID') {
        await repair([own, outside, {
          ...outside, transaction_id: 'third_transaction', allocation_id: 'third_allocation',
        }]);
      } else if (cause === 'older snapshot') await repair([own, outside], heldSequence - 1);
      else if (cause === 'equal snapshot') await repair([own, outside], heldSequence, heldAt);
      else await repair([outside]);
      expect((await f.payments()).map(row => Number(row.amount))).not.toContain(-7000);
      expect((await f.payments()).map(row => Number(row.amount))).not.toContain(-6000);
      expect(await refundIdentityReviews(f)().where({ status: 'open' })).not.toEqual([]);
      for (const recover of [retry, convert, release]) {
        expect(await recover(f)).toMatchObject({ code: 'source_unavailable' });
      }
      expect(await claimAdjustmentCreditWork(db, f.tenant)).toBeUndefined();
      expect(await f.credits()).toEqual(f.originalCredit);
      expect(refundRequests).toEqual(Array(3).fill(refundRequests[0]));

      // Changed and reused rows stay with Finance; a late or partial snapshot only delays release.
      await repair([own, outside]);
      if (cause === 'changed row' || cause === 'reused reversal ID') {
        expect((await f.payments()).map(row => Number(row.amount))).not.toContain(-7000);
        expect(await refundIdentityReviews(f)().where({ status: 'open' })).not.toEqual([]);
      } else {
        await expectOutsideRefundRecorded(fixture, true);
      }
    }, 40_000);

  it.each(['both rows', 'distinct row only'] as const)(
    'T019 outside refund waits for a lost sibling refund to be acknowledged and paid (%s first)', async first => {
      const { f, refund, corrected, wrong, repair, repeat } = await eventPostedRefund();
      const sibling = await f.submitAdjustment();
      await control('algapay/faults/lost-response/arm', { operation: 'POST /refunds', mode: 'destroy' });
      await f.engine.dispatchOutbox(f.tenant, f.connectionId);
      const distinct = { ...wrong, reversal_id: 'external_reversal' };
      await repair([distinct]);
      if (first === 'both rows') await repair([corrected, distinct]);
      expect(await paymentAmounts(f)).toEqual([-10000, 50000]);

      await f.cashCommands().where({ command_id: sibling.attempt.command_id }).update({ next_attempt_at: host.clock.now() });
      expect(await f.engine.dispatchOutbox(f.tenant, f.connectionId)).toMatchObject({ succeeded: 1 });
      const { payload } = await f.cashCommands().where({ command_id: sibling.attempt.command_id }).first();
      await f.deliver({
        ...refund, refund_id: payload.remote_refund_id, transaction_id: payload.remote_transaction_id,
        allocation_id: payload.remote_allocation_id,
      }, 'succeeded');
      expect(await paymentAmounts(f)).toEqual([-10000, -10000, 50000]);
      const second = {
        ...corrected, reversal_id: 'second_reversal',
        transaction_id: payload.remote_transaction_id, allocation_id: payload.remote_allocation_id,
      };
      await repair([corrected, second, distinct]);
      expect(await paymentAmounts(f)).toEqual([-10000, -10000, -10000, 50000]);
      expect(await refundIdentityReviews(f)().where({ status: 'open' })).toEqual([]);
      const resolved = await refundIdentityReviews(f)();
      await repeat();
      await repair([corrected, second, distinct]);
      expect(await refundIdentityReviews(f)()).toEqual(resolved);
      expect(await paymentAmounts(f)).toEqual([-10000, -10000, -10000, 50000]);
      expect((await f.effects()).filter(effect => effect.effect_kind === 'consumed_adjustment')).toHaveLength(1);
      expect(await f.credits()).toEqual(f.originalCredit);
      // Each Alga refund sent its original POST and one same-key replay.
      expect(new Set(refundRequests.map(request => JSON.stringify(request))).size).toBe(2);
      expect(refundRequests).toHaveLength(4);
    }, 40_000);

  async function beginRefundRecovery(f: AdjustmentFixture, lost: boolean) {
    if (lost) await control('algapay/faults/lost-response/arm', { operation: 'POST /refunds', mode: 'destroy' });
    expect(await f.engine.dispatchOutbox(f.tenant, f.connectionId)).toMatchObject(lost ? { retried: 1 } : { succeeded: 1 });
    return f.providerRefund();
  }

  async function replayRefundAcknowledgment(f: AdjustmentFixture, commandCount = 1) {
    await f.commandQuery().update({ next_attempt_at: host.clock.now() });
    expect(await f.engine.dispatchOutbox(f.tenant, f.connectionId)).toMatchObject({ succeeded: 1 });
    expect(refundRequests).toEqual(Array(3).fill(refundRequests[0]));
    expect(await f.cashCommands()).toHaveLength(commandCount);
  }

  async function expectRefundRecoveryHeld(f: AdjustmentFixture, commandCount = 1) {
    const requests = [...refundRequests];
    for (const recover of [retry, convert, release]) {
      expect(await recover(f)).toMatchObject({ code: 'source_unavailable' });
    }
    expect(await claimAdjustmentCreditWork(db, f.tenant)).toBeUndefined();
    expect(await f.credits()).toEqual(f.originalCredit);
    expect(await f.cashCommands()).toHaveLength(commandCount);
    expect(refundRequests).toEqual(requests);
  }

  function definitiveRefund(f: AdjustmentFixture, refund: Refund, path: 'event' | 'snapshot', status: 'succeeded' | 'failed' = 'succeeded') {
    host.clock.advance(10);
    const { snapshot, apply } = failedRefundSnapshot(f, refund);
    const event = { event_id: randomUUID(), sequence: ++syntheticSequence };
    const occurredAt = host.clock.now().toISOString();
    return path === 'event'
      ? () => f.deliver(refund, status, undefined, false, occurredAt, event)
      : () => apply({
        ...snapshot,
        reversals: [{ ...snapshot.reversals[0], status, reversal_id: refund.refund_id }],
      });
  }

  async function expectReconciledOrdinaryRefund(f: AdjustmentFixture, requestCount: number, remaining = 40000) {
    expect(await refundIdentityReviews(f)().where({ status: 'open' })).toEqual([]);
    expect(await externalReviews(f)).toEqual([]);
    const effects = await f.effects();
    expect(effects.filter(effect => effect.effect_kind === 'consumed_adjustment')).toMatchObject([
      { amount_minor: '10000' },
    ]);
    expect((await f.payments()).map(row => Number(row.amount)).sort((a, b) => a - b)).toEqual([-10000, 50000]);
    expect(await db('transactions').where({
      tenant: f.tenant, invoice_id: f.invoiceId, type: 'payment_reversal',
    }).select('amount')).toMatchObject([{ amount: '-10000' }]);
    expect(await f.credits()).toEqual(f.originalCredit);
    await expectBalances(f, 40000, 10000, 0);
    expect(await db.transaction(trx => quoteAlgaPayAdjustmentForInput(trx, f.tenant, {
      source: { invoiceId: f.invoiceId, connectionId: f.connectionId, paymentId: f.source.payment_id,
        allocationId: f.sourceAllocation.allocation_id },
      mode: 'refund', gross: remaining, cash: remaining, futureCredit: 0, reason: 'Synthetic requote',
      selection: { kind: 'lines', lines: [{ lineId: f.itemId, kind: 'gross', gross: remaining }] },
    }, 'USD'))).toMatchObject({
      kind: 'quoted', quote: { capacity: { maximumGross: remaining }, current: { amountDue: 0, availableFutureCredit: 0 } },
    });
    expect(refundRequests).toEqual(Array(requestCount).fill(refundRequests[0]));
  }

  it.each(Object.entries(mismatchFields).flatMap(([field, value]) =>
    evidenceOrders.map(order => ({ field, value, ...order }))))(
    'T019 acknowledgment identity matrix $field (lost $lost, corrected by $path, corrected first $correctFirst)',
    async ({ field, value, lost, path, correctFirst }) => {
      const f = await adjustmentFixture(50000, 10000, 'refund', true);
      const refund = await beginRefundRecovery(f, lost);
      const mismatch = () => f.deliver({ ...refund, [field]: value });
      const earlierProof = correctFirst ? definitiveRefund(f, refund, path) : undefined;
      await earlierProof?.();
      await mismatch();
      if (lost) {
        expect(await f.effects()).toEqual([]);
        expect(await f.payments()).toEqual([f.source]);
        const posts = [...refundRequests];
        expect(await claimAdjustmentCreditWork(db, f.tenant)).toBeUndefined();
        expect(await f.credits()).toEqual(f.originalCredit);
        expect(refundRequests).toEqual(posts);
        await replayRefundAcknowledgment(f);
      }
      const held = await refundIdentityReviews(f)().where({ status: 'open' });
      expect(held.length).toBeGreaterThan(0);
      await expectRefundRecoveryHeld(f);
      if (!correctFirst) expect(await f.effects()).toEqual([]);
      if (earlierProof) {
        expect(await f.payments()).toHaveLength(2);
        await earlierProof();
        expect(await refundIdentityReviews(f)().where({ status: 'open' })).toEqual(held);
      }
      const verify = definitiveRefund(f, refund, path);
      await verify();
      await verify();
      const history = (await refundIdentityReviews(f)()).flatMap(row => row.history);
      expect(history).toEqual(expect.arrayContaining([
        expect.objectContaining({ action: 'detected' }), expect.objectContaining({ action: 'refund_identity_verified' }),
      ]));
      await expectReconciledOrdinaryRefund(f, lost ? 3 : 2);
    }, 30_000,
  );

  it.each((['failed', 'succeeded'] as const).flatMap(incomplete =>
    evidenceOrders.map(order => ({ incomplete, ...order }))))(
    'T019 independent routing matrix incomplete $incomplete (lost $lost, complete $path, complete first $correctFirst)',
    async ({ incomplete, lost, path, correctFirst }) => {
      const f = await adjustmentFixture(50000, 10000, 'refund', true);
      const refund = await beginRefundRecovery(f, lost);
      const missingRoute = { event_id: randomUUID(), sequence: ++syntheticSequence };
      const deliverIncomplete = () => f.deliver({ ...refund, request_id: null, external_reference: null },
        incomplete, undefined, false, host.clock.now().toISOString(), missingRoute);
      const deliverComplete = () => definitiveRefund(f, refund, path, incomplete === 'failed' ? 'succeeded' : 'failed')();
      if (correctFirst) await deliverComplete();
      await deliverIncomplete();
      if (!correctFirst) await deliverComplete();
      if (lost) await replayRefundAcknowledgment(f);
      expect(await db('algapay_event_inbox').where({
        tenant: f.tenant, connection_id: f.connectionId, event_id: missingRoute.event_id,
      }).first()).toMatchObject({ request_id: null, external_reference: null });
      if (incomplete === 'failed') {
        await expectReconciledOrdinaryRefund(f, lost ? 3 : 2);
        expect(await f.payments()).toHaveLength(2);
        expect(await f.ledger.attempts().findOne({ attempt_id: f.attempt.attempt_id })).toMatchObject({
          state: 'succeeded', outcome_evidence: { status: 'succeeded' },
        });
      } else {
        expect(await f.effects()).toEqual([]);
        await expectRefundRecoveryHeld(f);
        await definitiveRefund(f, refund, path)();
        await closeContradictoryRefundReview(f);
      }
      await definitiveRefund(f, refund, path)();
      await expectReconciledOrdinaryRefund(f, lost ? 3 : 2);
    }, 30_000,
  );

  it.each([{ path: 'event', independent: false }, { path: 'snapshot', independent: false }, { path: 'event', independent: true }] as const)(
    'T019 retains conflicting $path evidence before acknowledgment (independent hold $independent)', async ({ path, independent }) => {
    const f = await adjustmentFixture(50000, 10000, 'refund', true);
    await control('algapay/faults/lost-response/arm', { operation: 'POST /refunds', mode: 'destroy' });
    expect((await f.engine.dispatchOutbox(f.tenant, f.connectionId)).retried).toBe(1);
    const refund = await f.providerRefund();
    await expect(f.deliver(refund, 'failed')).resolves.toMatchObject({ status: 'ignored' });
    if (path === 'snapshot') await f.engine.repairFromSnapshot(f.tenant, f.connectionId);
    else await expect(f.deliver(refund)).resolves.toMatchObject({ status: 'ignored' });
    expect(await f.payments()).toEqual([f.source]);
    const [paired] = await refundIdentityReviews(f)();
    expect(paired.history).toMatchObject([{ action: 'detected' }, { action: 'detected' }]);
    if (independent) await f.deliver({ ...refund, amount: refund.amount + 1 });
    await expectRefundRecoveryHeld(f);

    await f.commandQuery().update({ next_attempt_at: host.clock.now() });
    expect((await f.engine.dispatchOutbox(f.tenant, f.connectionId)).succeeded).toBe(1);
    expect(await f.payments()).toHaveLength(2);
    await expectBalances(f, 40000, 10000, 0);
    const openIdentity = () => refundIdentityReviews(f)().where({ status: 'open' });
    const openReviews = () => db('algapay_reconciliation_discrepancies').where({
      tenant: f.tenant, connection_id: f.connectionId, invoice_id: f.invoiceId, status: 'open',
    });
    const contradiction = { dedupe_key: `refund_contradictory_success:${f.attempt.attempt_id}` };
    if (independent) {
      const [review] = await openIdentity();
      expect(review.history.at(-1)).toMatchObject({ action: 'refund_observation_verified' });
      expect(await openReviews()).toHaveLength(2);
      await closeContradictoryRefundReview(f);
      await expectRefundRecoveryHeld(f);
      await definitiveRefund(f, refund, 'event')();
    } else {
      expect(await openReviews()).toMatchObject([contradiction]);
      await closeContradictoryRefundReview(f);
    }
    expect(await openReviews()).toEqual([]);
    await expectReconciledOrdinaryRefund(f, 3);
    expect(refundRequests).toEqual([refundRequests[0], refundRequests[0], refundRequests[0]]);
    expect(await f.cashCommands()).toHaveLength(1);
    expect(await f.ledger.attempts().latest(f.adjustment.adjustment_id, f.leg.leg_id)).toMatchObject({
      state: 'failed', outcome_evidence: {
        status: 'failed', event_id: expect.any(String),
        contradictory_success: { status: 'succeeded', event_id: path === 'event' ? expect.any(String) : null, transaction_id: refund.transaction_id },
      },
    });
  }, 30_000);

  it('T019 serializes release against retry and conversion', async () => {
    const f = await adjustmentFixture(50000, 10000, 'refund', true);
    await failCash(f);
    const decisions = await Promise.all([release(f), retry(f), convert(f)]);
    expect(decisions.filter(result => result.kind !== 'rejected')).toHaveLength(1);
    expect(await f.payments()).toEqual([f.source]);
    expect(await f.effects()).toEqual([]);
  }, 30_000);

  async function raceRecovery(f: AdjustmentFixture, conversionFirst: boolean) {
    const operations = conversionFirst ? [convert, retry] : [retry, convert];
    const blocker = await db.transaction();
    const pending: Array<ReturnType<typeof convert> | ReturnType<typeof retry>> = [];
    try {
      await blocker('invoices').where({ tenant: f.tenant, invoice_id: f.invoiceId }).forUpdate().first();
      const { rows: [{ pid }] } = await blocker.raw('select pg_backend_pid() as pid');
      for (const operation of operations) {
        pending.push(operation(f));
        // The first contender holds the connection lock while it waits for the
        // invoice. The second waits behind it on a separate PostgreSQL backend.
        await vi.waitFor(async () => {
          const { rows: [{ contenders }] } = await db.raw(`
            WITH RECURSIVE waiting(pid) AS (
              SELECT ?::integer
              UNION
              SELECT activity.pid FROM pg_stat_activity activity, waiting
              WHERE activity.datname = current_database() AND waiting.pid = ANY(pg_blocking_pids(activity.pid))
            )
            SELECT count(*)::int - 1 AS contenders FROM waiting
          `, [pid]);
          expect(contenders).toBe(pending.length);
        }, { timeout: 5000 });
      }
      await blocker.commit();
    } finally {
      if (!blocker.isCompleted()) await blocker.rollback();
      await Promise.allSettled(pending);
    }
    return Promise.all(pending);
  }

  async function expectBalances(f: AdjustmentFixture, cash: number, offset: number, available: number, due = 0) {
    const payments = await f.payments();
    const netPaid = payments.reduce((sum, row) => sum + Number(row.amount), 0);
    const invoice = await f.invoice();
    expect(netPaid).toBe(cash);
    expect(Number(invoice.credit_applied)).toBe(offset);
    expect(Number(invoice.total_amount)).toBe(50000);
    expect(computeBalanceDue({
      totalAmount: Number(invoice.total_amount), creditApplied: Number(invoice.credit_applied), totalPaid: netPaid,
    })).toBe(due);
    expect((await f.credits()).reduce((sum, row) => sum + Number(row.remaining_amount), 0)).toBe(available);
  }

  it('T016 retains failed cash while credit issues and retries cash once at its compensation limit', async () => {
    const f = await adjustmentFixture(50000, 10000, 'split', true, 'qbo');
    expect(await adjustmentAccounting(f.tenant)).toHaveLength(0);
    expect(await adjustmentDetail(f)).toMatchObject({ outcome: 'pending' });
    expect(await retry(f)).toMatchObject({ code: 'ineligible' });

    const failure = failedRefund(f);
    await f.ack(failure);
    expect(await retry(f)).toMatchObject({ code: 'ineligible' });
    expect(await f.deliver(failure, 'failed')).toMatchObject({ status: 'applied' });

    const claims = await Promise.all([
      claimAdjustmentCreditWork(db, f.tenant), claimAdjustmentCreditWork(db, f.tenant),
    ]);
    const stale = claims.find(claim => claim !== undefined)!;
    expect(claims.filter(Boolean)).toHaveLength(1);
    await db('algapay_adjustment_attempts').where({ tenant: f.tenant, attempt_id: stale.attemptId })
      .update({ lease_expires_at: new Date(0) });
    await db.transaction(async trx => {
      await algapayAdjustmentTables(trx, f.tenant).legs().lockOne({ leg_id: stale.legId });
      expect(await claimAdjustmentCreditWork(db, f.tenant)).toBeUndefined();
    });
    const owned = (await claimAdjustmentCreditWork(db, f.tenant))!;
    expect(owned.attemptId).toBe(stale.attemptId);
    expect(owned.leaseToken).not.toBe(stale.leaseToken);
    expect(await fulfillAdjustmentCreditWork(db, stale)).toBe('unowned');
    admission.enabled = false;
    const roles = db('user_roles').where({ tenant: f.tenant, user_id: f.user.user_id, role_id: f.roleId });
    await roles.clone().delete();
    expect(await fulfillAdjustmentCreditWork(db, owned)).toBe('succeeded');
    await db('user_roles').insert({ tenant: f.tenant, user_id: f.user.user_id, role_id: f.roleId });
    await expectBalances(f, 50000, 0, 5000);
    const [creditOp] = await adjustmentAccounting(f.tenant);
    expect(await adjustmentAccounting(f.tenant)).toMatchObject([{ operation: 'algapay_spendable_credit' }]);
    expect(await f.effects()).toHaveLength(0);
    expect(await adjustmentDetail(f)).toMatchObject({
      outcome: 'partially_complete', legs: [{ kind: 'cash', state: 'failed', retry: null }, { kind: 'credit', state: 'succeeded' }],
    });
    expect(await retry(f)).toMatchObject({ code: 'disabled' });
    admission.enabled = true;

    const [settlement] = await db.transaction(trx => inspectAlgaPayAdjustmentSettlements(trx, f.tenant, f.invoiceId));
    expect(settlement.state.commitments).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'reservation', id: f.leg.leg_id, amount: 10000 }),
      expect.objectContaining({ kind: 'issued_credit', amount: 5000 }),
    ]));
    const { command } = await syncStore.connectionTransaction(f.tenant, f.connectionId, tx => tx.insertCommand(f.tenant, {
      connectionId: f.connectionId, delegationId: f.delegationId, operation: 'refund.create', idempotencyKey: randomUUID(),
      payload: { version: 1, invoice_id: f.invoiceId, payment_id: failure.payment_id, amount: 35001,
        original_transaction_id: failure.original_transaction_id, currency: 'USD', reason: 'Competing legacy obligation' },
    }));
    const competing = f.cashCommands().where({ command_id: command.command_id });
    expect(await retry(f)).toMatchObject({ code: 'over_limit' });
    await competing.clone().update({ payload: { ...command.payload, amount: 35000 } });
    const results = await Promise.all([retry(f), retry(f)]);
    expect(results[0]).toMatchObject({ kind: 'retry_accepted', attemptNumber: 2 });
    expect(results[0]).toEqual(results[1]);
    // The fixture's unrelated command exercises reservation accounting only.
    await competing.clone().update({ status: 'cancelled' });
    const successor = await f.ledger.attempts().latest(f.adjustment.adjustment_id, f.leg.leg_id);
    const cashWork = await f.cashCommands().where({ command_id: successor!.command_id }).first();
    expect(cashWork).toMatchObject({ idempotency_key: successor!.attempt_id,
      payload: { initiator_reference: successor!.attempt_id, amount: 10000 },
    });
    expect(cashWork.payload).not.toHaveProperty('remote_refund_id');
    expect(await f.deliver(failure, 'failed')).toMatchObject({ status: 'applied' });
    expect((await f.engine.dispatchOutbox(f.tenant, f.connectionId)).succeeded).toBe(1);
    expect(await adjustmentDetail(f)).toMatchObject({ outcome: 'partially_complete' });
    expect(await retry(f, successor!)).toMatchObject({ code: 'ineligible' });
    await f.engine.pollEvents(f.tenant, f.connectionId);
    await f.engine.repairFromSnapshot(f.tenant, f.connectionId);
    await f.engine.dispatchOutbox(f.tenant, f.connectionId);
    await runAdjustmentCreditWorker(db, f.tenant);
    await expectBalances(f, 40000, 10000, 5000);
    expect(await adjustmentAccounting(f.tenant)).toMatchObject([
      { operation: 'algapay_cash_correction' }, { op_id: creditOp.op_id },
    ]);
    expect((await f.effects()).map(effect => [effect.effect_kind, Number(effect.amount_minor)]).sort())
      .toEqual([['cash_reversal', 10000], ['consumed_adjustment', 10000]]);
    expect(await f.payments()).toHaveLength(2);
    expect(await f.credits()).toHaveLength(1);
    expect(await f.deliver(failure, 'failed')).toMatchObject({ status: 'applied' });
    expect(await adjustmentDetail(f)).toMatchObject({
      outcome: 'complete',
      legs: [{ attempts: [{ state: 'failed' }, { state: 'succeeded' }] }, { attempts: [{ state: 'succeeded' }] }],
    });
    expect(await retry(f, successor!)).toMatchObject({ code: 'ineligible' });
    expect(await f.deliver(failure, 'succeeded')).toMatchObject({ status: 'applied' });
    expect(await f.payments()).toHaveLength(3);
    expect(Number((await f.invoice()).credit_applied)).toBe(10000);
    expect(await f.effects()).toHaveLength(2);
  }, 30_000);

  it.each([true, false])('T017 serializes retry and conversion (conversion first: %s)', async conversionFirst => {
    const f = await adjustmentFixture(50000, 10000, 'split', true);
    const failure = await failCash(f);
    await runAdjustmentCreditWorker(db, f.tenant);
    const [originalCredit] = await f.credits();
    expect(Number(originalCredit.remaining_amount)).toBe(5000);
    const originalAttempt = await f.ledger.attempts().latest(f.adjustment.adjustment_id, f.leg.leg_id);
    const ids = { adjustment_id: f.adjustment.adjustment_id };
    if (conversionFirst) {
      const { command } = await syncStore.connectionTransaction(f.tenant, f.connectionId, tx => tx.insertCommand(f.tenant, {
        connectionId: f.connectionId, delegationId: f.delegationId, operation: 'refund.create', idempotencyKey: randomUUID(),
        payload: {
          version: 1, invoice_id: f.invoiceId, payment_id: f.source.metadata.algapay_payment_id,
          original_transaction_id: f.sourceAllocation.transaction_id, amount: 35001,
          currency: f.adjustment.currency_code, reason: 'Competing legacy obligation',
        },
      }));
      expect(await convert(f)).toMatchObject({ code: 'over_limit' });
      await f.cashCommands().where({ command_id: command.command_id }).delete();
    }
    const originalCommands = await f.cashCommands();
    const [accepted, refused] = await raceRecovery(f, conversionFirst);

    if (!conversionFirst) {
      expect(accepted).toMatchObject({ kind: 'retry_accepted', attemptNumber: 2 });
      expect(refused).toMatchObject({ kind: 'rejected', code: 'stale_attempt' });
      expect(await retry(f)).toEqual(accepted);
      expect(await f.cashCommands()).toHaveLength(2);
      expect(await f.ledger.attempts().findMany({ ...ids, leg_id: f.leg.leg_id })).toHaveLength(2);
      expect(await f.ledger.legs().findMany(ids)).toHaveLength(2);
      await runAdjustmentCreditWorker(db, f.tenant);
      expect(await f.credits()).toEqual([originalCredit]);
      expect(await f.ledger.effects().findMany(ids)).toHaveLength(1);
      await expectBalances(f, 50000, 0, 5000);
      return;
    }

    if (accepted.kind !== 'conversion_accepted') throw new Error(JSON.stringify(accepted));
    expect(refused).toMatchObject({ kind: 'rejected', code: 'ineligible' });
    const { replacementLegId, attemptId } = accepted;
    const replacementIds = { ...ids, leg_id: replacementLegId };
    expect(await f.ledger.legs().findOne(replacementIds)).toMatchObject({
      replaces_leg_id: f.leg.leg_id, kind: 'credit', state: 'reserved', billing_profile_id: f.profileId,
    });
    const [{ state: pending }] = await db.transaction(trx => inspectAlgaPayAdjustmentSettlements(trx, f.tenant, f.invoiceId));
    expect(calculateSettlementCapacity(pending, 'credit')).toMatchObject({
      maximumGross: 35000, invoice: { reserved: 10000, issuedCredit: 5000 },
    });
    const claim = await claimAdjustmentCreditWork(db, f.tenant);
    expect(claim).toMatchObject({ legId: replacementLegId, attemptId });
    expect(await fulfillAdjustmentCreditWork(db, claim!)).toBe('succeeded');

    const effects = await f.ledger.effects().findMany(ids, { column: 'amount_minor' });
    const credits = await f.credits();
    const notes = await db('invoices').where({
      tenant: f.tenant, client_id: f.clientId, invoice_type: 'credit_note',
    }).orderBy('total_amount');
    expect(notes.map(note => Number(note.total_amount))).toEqual([-10000, -5000]);
    for (const note of notes) {
      expect(note).toMatchObject({ invoice_number: expect.stringMatching(/^CM/), credit_expiration_date: null,
        billing_profile_id: f.profileId, currency_code: f.adjustment.currency_code });
    }
    expect(effects.map(effect => [effect.effect_kind, Number(effect.amount_minor)])).toEqual([
      ['credit_issuance', 5000], ['credit_issuance', 10000],
    ]);
    const issuances = await db('transactions').where({ tenant: f.tenant }).whereIn('transaction_id', effects.map(effect => effect.transaction_id));
    expect(issuances).toHaveLength(2);
    expect(issuances.find(row => row.refund_origin_leg_id === replacementLegId)).toMatchObject({
      expiration_date: null, billing_profile_id: f.profileId, currency_code: f.adjustment.currency_code,
      type: 'credit_issuance_from_negative_invoice',
    });
    expect(credits).toHaveLength(2);
    expect(credits).toContainEqual(originalCredit);
    const convertedCredit = credits.find(row => row.refund_origin_leg_id === replacementLegId);
    expect(Number(convertedCredit.remaining_amount)).toBe(10000);
    expect(convertedCredit).toMatchObject({
      expiration_date: null, is_expired: false,
      billing_profile_id: f.profileId, currency_code: f.adjustment.currency_code,
    });
    expect(await f.deliver(failure, 'failed')).toMatchObject({ status: 'applied' });
    expect(await db('algapay_reconciliation_discrepancies').where({ tenant: f.tenant, connection_id: f.connectionId }))
      .toEqual([]);
    expect(await f.ledger.attempts().latest(f.adjustment.adjustment_id, f.leg.leg_id)).toEqual(originalAttempt);
    expect(await adjustmentDetail(f)).toMatchObject({
      outcome: 'complete',
      legs: expect.arrayContaining([
        expect.objectContaining({ kind: 'cash', state: 'replaced', retry: null, attempts: [
          expect.objectContaining({ state: 'failed', failureCode: 'refund_failed' }),
        ] }),
        expect.objectContaining({ legId: replacementLegId, replacesLegId: f.leg.leg_id, state: 'succeeded' }),
        expect.objectContaining({ legId: f.creditLeg!.leg_id, state: 'succeeded' }),
      ]),
    });
    await expectBalances(f, 50000, 0, 15000);
    expect(await f.payments()).toEqual([f.source]);
    expect(await db('credit_allocations').where({ tenant: f.tenant, invoice_id: f.invoiceId })).toEqual([]);
    const [{ state: fulfilled }] = await db.transaction(trx => inspectAlgaPayAdjustmentSettlements(trx, f.tenant, f.invoiceId));
    expect(calculateSettlementCapacity(fulfilled, 'credit')).toMatchObject({
      maximumGross: 35000, invoice: { reserved: 0, issuedCredit: 15000, reversed: 0 },
    });
    expect(await convert(f)).toEqual(accepted);
    expect(await fulfillAdjustmentCreditWork(db, claim!)).toBe('succeeded');
    expect(await claimAdjustmentCreditWork(db, f.tenant)).toBeUndefined();
    expect(await f.deliver(failure, 'succeeded')).toMatchObject({ status: 'applied' });
    expect(await f.payments()).toHaveLength(2);
    expect(await f.deliver({ ...failure, allocation_id: 'different_failed_allocation' }, 'failed')).toMatchObject({
      status: 'quarantined', discrepancyCode: 'refund_identity_conflict',
    });
    expect(await f.cashCommands()).toEqual(originalCommands);
    expect(await f.ledger.legs().findMany(ids)).toHaveLength(3);
    expect(await f.ledger.attempts().findMany(ids)).toHaveLength(3);
    expect(await f.ledger.effects().findMany(ids, { column: 'amount_minor' })).toEqual(effects);
    expect(await f.credits()).toEqual(credits);
    expect(await db('invoices').where({
      tenant: f.tenant, client_id: f.clientId, invoice_type: 'credit_note',
    }).orderBy('total_amount')).toEqual(notes);
  }, 30_000);

  it.each(['retry', 'release'] as const)('T019 preserves the converted refund allocation through issuance rollback and %s', async recovery => {
    const f = await adjustmentFixture(50000, 10021, 'refund', true);
    const refund = await f.providerRefund();
    await f.ack(refund);
    expect(await f.deliver(refund, 'failed')).toMatchObject({ status: 'applied' });
    const ids = { adjustment_id: f.adjustment.adjustment_id };
    const cashIds = { ...ids, leg_id: f.leg.leg_id };
    const before = await f.ledger.legs().findMany(ids);
    const allocations = await f.ledger.componentAllocations().findMany(cashIds);
    expect(allocations).toMatchObject([{ gross_minor: '10021', discounted_base_minor: '9019', tax_minor: '1002' }]);
    const admin = knex({
      client: 'pg',
      connection: {
        host: process.env.DB_HOST, port: Number(process.env.DB_PORT),
        user: process.env.DB_USER_ADMIN || 'postgres',
        password: await getSecret('postgres_password', 'DB_PASSWORD_ADMIN', 'postpass123'), database: databaseName,
      },
    });
    const attemptCheck = 's15_fail_credit_attempt';
    const effectCheck = 's15_fail_credit_effect';
    try {
      await admin.raw('ALTER TABLE algapay_adjustment_attempts ADD CONSTRAINT ?? CHECK (command_id IS NOT NULL) NOT VALID', [attemptCheck]);
      expect(await convert(f)).toMatchObject({ kind: 'rejected', code: 'source_unavailable' });
      expect(await f.ledger.legs().findMany(ids)).toEqual(before);
      expect(await f.ledger.componentAllocations().findMany(ids)).toEqual(allocations);
      expect(await f.ledger.attempts().findMany(ids)).toHaveLength(1);
      expect(await claimAdjustmentCreditWork(db, f.tenant)).toBeUndefined();
      await admin.raw('ALTER TABLE algapay_adjustment_attempts DROP CONSTRAINT ??', [attemptCheck]);

      const results = await Promise.all([convert(f), convert(f)]);
      const [accepted] = results;
      if (accepted.kind !== 'conversion_accepted') throw new Error(JSON.stringify(accepted));
      expect(results[1]).toEqual(accepted);
      const replacementIds = { ...ids, leg_id: accepted.replacementLegId };
      expect(await f.ledger.componentAllocations().findMany(replacementIds)).toEqual(
        allocations.map(row => ({ ...row, leg_id: accepted.replacementLegId })),
      );
      await admin.raw("ALTER TABLE algapay_adjustment_effects ADD CONSTRAINT ?? CHECK (effect_kind <> 'credit_issuance') NOT VALID", [effectCheck]);
      await runAdjustmentCreditWorker(db, f.tenant);
      expect(await f.ledger.effects().findMany(ids)).toEqual([]);
      expect(await f.credits()).toEqual(f.originalCredit);
      expect(await f.ledger.creditOrigins().findMany({ credit_origin_id: accepted.replacementLegId })).toEqual([]);
      expect(await retry(f)).toMatchObject({ code: 'ineligible' });
      expect(await convert(f)).toEqual(accepted);
      const failed = await f.ledger.attempts().latest(f.adjustment.adjustment_id, accepted.replacementLegId);
      expect(failed).toMatchObject({ state: 'failed', failure_code: 'credit_issuance_failed' });
      await admin.raw('ALTER TABLE algapay_adjustment_effects DROP CONSTRAINT ??', [effectCheck]);
      if (recovery === 'release') {
        const receipt = await releaseAlgaPayAdjustmentLeg(db, f.tenant, f.user, {
          ...recoveryInput(f, failed!), resolution: 'Finance approved release after credit issuance rolled back',
        });
        expect(receipt).toMatchObject({ kind: 'release_accepted', amount: 10021 });
        const audit = await f.ledger.attempts().latest(ids.adjustment_id, replacementIds.leg_id);
        expect(audit?.outcome_evidence).toMatchObject({
          ...failed!.outcome_evidence,
          release: { actor_id: f.user.user_id, amount_minor: 10021, released_at: expect.any(String),
            resolution: 'Finance approved release after credit issuance rolled back' },
        });
        await recordRecoveryEvidence(f, 'released replacement', 'after finance releases the failed replacement', receipt);

        await f.engine.repairFromSnapshot(f.tenant, f.connectionId);
        expect(await f.ledger.effects().findMany(ids)).toEqual([]);
        await recordRecoveryEvidence(f, 'released replacement', 'late cash success opens reconciliation');
        await closeContradictoryRefundReview(f);
        expect(await f.deliver(refund)).toMatchObject({ status: 'applied' });
        expect(await f.deliver(refund, 'failed')).toMatchObject({ status: 'applied' });
        await f.engine.repairFromSnapshot(f.tenant, f.connectionId);
        await f.engine.dispatchOutbox(f.tenant, f.connectionId);
        await runAdjustmentCreditWorker(db, f.tenant);

        expect(await f.ledger.attempts().latest(ids.adjustment_id, replacementIds.leg_id)).toEqual(audit);
        expect(await f.ledger.attempts().latest(ids.adjustment_id, f.leg.leg_id)).toMatchObject({
          outcome_evidence: { status: 'failed', contradictory_success: { transaction_id: refund.transaction_id } },
        });
        expect(await retry(f, failed!)).toMatchObject({ code: 'ineligible' });
        expect(await convert(f)).toMatchObject({ code: 'ineligible' });
        expect(await claimAdjustmentCreditWork(db, f.tenant)).toBeUndefined();
        expect(await f.cashCommands()).toHaveLength(1);
        expect(refundRequests).toHaveLength(1);
        expect(await f.credits()).toEqual(f.originalCredit);
        expect(await f.ledger.effects().findMany(ids)).toEqual([]);
        expect(Number((await f.invoice()).credit_applied)).toBe(0);
        expect((await f.payments()).map(row => Number(row.amount)).sort()).toEqual([-10021, 50000]);
        expect(await db('transactions').where({ tenant: f.tenant, invoice_id: f.invoiceId, type: 'payment_reversal' }))
          .toHaveLength(1);
        const [{ state }] = await db.transaction(trx => inspectAlgaPayAdjustmentSettlements(trx, f.tenant, f.invoiceId));
        expect(calculateSettlementCapacity(state, 'credit')).toMatchObject({
          maximumGross: 39979, invoice: { reversed: 10021, issuedCredit: 0, reserved: 0 },
        });
        expect(await db('algapay_reconciliation_discrepancies').where({
          tenant: f.tenant, dedupe_key: `refund_contradictory_success:${f.attempt.attempt_id}`,
        })).toMatchObject([{ status: 'resolved', history: [{ action: 'detected' }, { action: 'staff_resolved' }] }]);
        await recordRecoveryEvidence(f, 'released replacement', 'after closure and repeated evidence');
        return;
      }
      expect(await retry(f, failed!)).toMatchObject({ kind: 'retry_accepted', attemptNumber: 2 });
      await runAdjustmentCreditWorker(db, f.tenant);
      await runAdjustmentCreditWorker(db, f.tenant);
      expect(await convert(f)).toEqual(accepted);
      expect(await retry(f)).toMatchObject({ code: 'ineligible' });
      expect(await f.ledger.effects().findMany(ids)).toMatchObject([{ effect_kind: 'credit_issuance', amount_minor: '10021' }]);
      expect(await adjustmentDetail(f)).toMatchObject({ outcome: 'complete' });
      expect(await f.ledger.legs().findMany(ids)).toHaveLength(2);
      expect(await f.cashCommands()).toHaveLength(1);
      expect(await f.payments()).toEqual([f.source]);
    } finally {
      await admin.raw('ALTER TABLE algapay_adjustment_attempts DROP CONSTRAINT IF EXISTS ??', [attemptCheck]);
      await admin.raw('ALTER TABLE algapay_adjustment_effects DROP CONSTRAINT IF EXISTS ??', [effectCheck]);
      await admin.destroy();
    }
  }, 30_000);

  it('refuses conversion when definitive failure has conflicting success evidence', async () => {
    const f = await adjustmentFixture(50000, 10000, 'refund', true);
    await failCash(f);
    expect(await f.deliver(failedRefund(f), 'succeeded')).toMatchObject({ status: 'applied' });
    expect(await convert(f)).toMatchObject({ kind: 'rejected', code: 'source_unavailable' });
    expect(await f.ledger.legs().findMany({ adjustment_id: f.adjustment.adjustment_id })).toMatchObject([{ state: 'failed' }]);
    expect(await claimAdjustmentCreditWork(db, f.tenant)).toBeUndefined();
    expect(await f.payments()).toHaveLength(2);
  }, 30_000);

  it('excludes repayment conversion while retaining cash retry', async () => {
    const f = await adjustmentFixture(50000, 10000, 'repayment');
    await f.grantRecovery();
    await failCash(f);
    expect(await convert(f)).toMatchObject({ code: 'permission_denied' });
    expect(await retry(f)).toMatchObject({ kind: 'retry_accepted', attemptNumber: 2 });
    expect(await f.ledger.legs().findMany({ adjustment_id: f.adjustment.adjustment_id })).toHaveLength(1);
    expect(await claimAdjustmentCreditWork(db, f.tenant)).toBeUndefined();
  }, 30_000);

  it('T018 rolls back intermediate credit writes and retries credit alone after posted cash', async () => {
    const f = await adjustmentFixture(50000, 10000, 'split', true, 'qbo');
    expect((await f.engine.dispatchOutbox(f.tenant, f.connectionId)).succeeded).toBe(1);
    await f.engine.pollEvents(f.tenant, f.connectionId);
    const cashEffects = await f.effects();
    const [cashOp] = await adjustmentAccounting(f.tenant);
    expect(cashOp).toMatchObject({ operation: 'algapay_cash_correction' });
    expect(cashEffects.map(effect => [effect.effect_kind, Number(effect.amount_minor)]).sort())
      .toEqual([['cash_reversal', 10000], ['consumed_adjustment', 10000]]);

    const admin = knex({
      client: 'pg',
      connection: {
        host: process.env.DB_HOST, port: Number(process.env.DB_PORT),
        user: process.env.DB_USER_ADMIN || 'postgres',
        password: await getSecret('postgres_password', 'DB_PASSWORD_ADMIN', 'postpass123'), database: databaseName,
      },
    });
    const check = 's14_fail_credit_effect';
    try {
      // Reject the last financial insert after the note, issuance and tracking writes.
      await admin.raw("ALTER TABLE algapay_adjustment_effects ADD CONSTRAINT ?? CHECK (effect_kind <> 'credit_issuance') NOT VALID", [check]);
      await runAdjustmentCreditWorker(db, f.tenant);
      await expectBalances(f, 40000, 10000, 0);
      expect(await adjustmentAccounting(f.tenant)).toEqual([cashOp]);
      for (const table of ['invoices', 'transactions', 'credit_tracking']) {
        expect(await db(table).where({ tenant: f.tenant, refund_origin_leg_id: f.creditLeg!.leg_id })).toHaveLength(0);
      }
      expect(await f.ledger.creditOrigins().findMany({ credit_origin_id: f.creditLeg!.leg_id })).toHaveLength(0);
      expect(await adjustmentDetail(f)).toMatchObject({
        outcome: 'partially_complete', legs: [{ kind: 'cash', state: 'succeeded' },
          { kind: 'credit', state: 'failed', retry: { failedAttemptId: f.creditAttempt!.attempt_id } }],
      });
      const [{ state }] = await db.transaction(trx => inspectAlgaPayAdjustmentSettlements(trx, f.tenant, f.invoiceId));
      expect(state.commitments).toContainEqual(expect.objectContaining({
        kind: 'reservation', id: f.creditLeg!.leg_id, amount: 5000,
      }));
      expect(await retry(f, f.creditAttempt!)).toMatchObject({ kind: 'retry_accepted', attemptNumber: 2 });
      await runAdjustmentCreditWorker(db, f.tenant);
      expect(await adjustmentDetail(f)).toMatchObject({ legs: [{}, { attempts: [
        { state: 'failed', failureCode: 'credit_issuance_failed' },
        { state: 'failed', failureCode: 'credit_issuance_failed', supersedesAttemptNumber: 1 },
      ] }] });
    } finally {
      await admin.raw('ALTER TABLE algapay_adjustment_effects DROP CONSTRAINT IF EXISTS ??', [check]);
      await admin.destroy();
    }

    const failed = await f.ledger.attempts().latest(f.adjustment.adjustment_id, f.creditLeg!.leg_id);
    expect(await retry(f, failed!)).toMatchObject({ kind: 'retry_accepted', attemptNumber: 3 });
    expect(await retry(f, f.creditAttempt!)).toMatchObject({ code: 'stale_attempt' });
    await runAdjustmentCreditWorker(db, f.tenant);
    await runAdjustmentCreditWorker(db, f.tenant);
    await expectBalances(f, 40000, 10000, 5000);
    expect(await adjustmentAccounting(f.tenant)).toMatchObject([
      { op_id: cashOp.op_id }, { operation: 'algapay_spendable_credit' },
    ]);
    expect(await f.effects()).toEqual(cashEffects);
    expect(await f.cashCommands()).toHaveLength(1);
    expect(await f.credits()).toMatchObject([{
      refund_origin_leg_id: f.creditLeg!.leg_id, billing_profile_id: f.profileId,
      currency_code: 'USD', is_expired: false, expiration_date: null,
    }]);
    expect(await adjustmentDetail(f)).toMatchObject({ outcome: 'complete' });
  }, 30_000);

  it.each(['consumed correction', 'accounting insert'] as const)(
    'T015 rolls back a failure during %s and recovers through the snapshot without another payout', async failure => {
      const f = await adjustmentFixture(50000, 10000, 'refund', false, 'qbo');
      const refund = await f.providerRefund();
      await f.ack(refund);
      expect(await adjustmentAccounting(f.tenant)).toHaveLength(0);

      const cursor = () => db('algapay_event_cursors').where({ tenant: f.tenant, connection_id: f.connectionId }).first();
      const notices = () => publishedWorkflowEvents.filter(event => event.eventType === 'PAYMENT_REFUNDED');
      const before = await cursor();
      const processor = f.processor();
      const beforeReversals = (await processor.fetchCompleteSnapshot()).reversals;
      const beforePayouts = await processor.listPayouts();
      expect(beforeReversals).toHaveLength(1);
      const admin = adjustmentTestAdmin();
      const table = failure === 'consumed correction' ? 'transactions' : 'accounting_sync_operations';
      const predicate = failure === 'consumed correction'
        ? "type <> 'price_adjustment'" : "operation <> 'algapay_cash_correction'";
      try {
        await admin.raw(`ALTER TABLE ?? ADD CONSTRAINT s20_fail_posting CHECK (${predicate}) NOT VALID`, [table]);
        await expect(f.engine.pollEvents(f.tenant, f.connectionId)).rejects.toThrow(/s20_fail_posting/);
        expect(await f.payments()).toEqual([f.source]);
        const rolledBack = {
          effects: (await f.effects()).length,
          accounting: (await adjustmentAccounting(f.tenant)).length,
          reversals: (await db('transactions').where({ tenant: f.tenant, type: 'payment_reversal' })).length,
          correctionNotes: (await db('invoices').where({ tenant: f.tenant, invoice_type: 'credit_note' })).length,
          notices: notices().length,
        };
        expect(rolledBack).toEqual({ effects: 0, accounting: 0, reversals: 0, correctionNotes: 0, notices: 0 });
        expect(await cursor()).toEqual(before);
        reportS20Evidence(`T015 rollback during ${failure}`, rolledBack);
      } finally {
        try {
          await admin.raw('ALTER TABLE ?? DROP CONSTRAINT IF EXISTS s20_fail_posting', [table]);
        } finally {
          await admin.destroy();
        }
      }

      await f.engine.repairFromSnapshot(f.tenant, f.connectionId);
      const effects = await f.effects();
      const reversed = effects.find(effect => effect.effect_kind === 'cash_reversal')!;
      const consumed = effects.find(effect => effect.effect_kind === 'consumed_adjustment')!;
      expect(effects).toHaveLength(2);
      expect([reversed, consumed]).not.toContain(undefined);
      const ops = await adjustmentAccounting(f.tenant);
      expect(ops).toMatchObject([{
        operation: 'algapay_cash_correction', status: 'pending', attempts: 0,
        target_realm: 'company-a', target_organisation_id: 'company-a',
        algapay_effect_id: reversed.effect_id,
        payload: {
          currency: 'USD', effectId: reversed.effect_id, legId: f.leg.leg_id,
          transactionId: reversed.transaction_id,
          source: { invoiceId: f.invoiceId, paymentId: f.source.payment_id, allocationId: f.sourceAllocation.allocation_id },
          cash: { paymentId: reversed.reversal_payment_id, amountMinor: 10000, refundId: refund.refund_id },
          consumedCorrection: {
            effectId: consumed.effect_id, transactionId: consumed.transaction_id, allocationId: consumed.credit_allocation_id,
          },
        },
      }]);
      expect(await db('tenant_external_entity_mappings').where({ tenant: f.tenant })).toHaveLength(0);
      expect(await f.payments()).toHaveLength(2);
      expect(notices()).toHaveLength(1);

      accountingQbo.set(f.tenant, 'company-b');
      await f.engine.repairFromSnapshot(f.tenant, f.connectionId);
      await f.engine.pollEvents(f.tenant, f.connectionId);
      expect(await f.deliver(refund)).toMatchObject({ status: 'applied' });
      expect(await adjustmentAccounting(f.tenant)).toEqual(ops);
      expect(await f.effects()).toEqual(effects);
      expect(await f.payments()).toHaveLength(2);
      const refundCommands = (await f.cashCommands()).length;
      expect(refundCommands).toBe(1);
      expect(await f.engine.dispatchOutbox(f.tenant, f.connectionId)).toMatchObject({ succeeded: 0 });
      const afterReversals = (await processor.fetchCompleteSnapshot()).reversals;
      const afterPayouts = await processor.listPayouts();
      expect(afterReversals).toEqual(beforeReversals);
      expect(afterPayouts).toEqual(beforePayouts);
      expect(notices()).toHaveLength(1);
      reportS20Evidence(`T015 recovery after ${failure}`, {
        effectKinds: effects.map(effect => effect.effect_kind), accounting: ops.length, notices: notices().length,
        refundCommands, processorReversals: [beforeReversals.length, afterReversals.length],
        processorPayouts: [beforePayouts.data.length, afterPayouts.data.length],
        originalOrganisation: ops[0].target_organisation_id, currentOrganisation: accountingQbo.get(f.tenant),
      });
    }, 30_000,
  );

  it('binds both split effects to the same Xero organisation and preserves exact stored amounts and fees', async () => {
    const f = await adjustmentFixture(50000, 10000, 'split', false, 'xero');
    expect(await adjustmentAccounting(f.tenant)).toMatchObject([{ operation: 'algapay_spendable_credit' }]);
    const refund = await f.providerRefund();
    await f.ack(refund);
    await f.engine.pollEvents(f.tenant, f.connectionId);
    const ops = await adjustmentAccounting(f.tenant);
    expect(ops.map(op => [op.operation, op.target_realm, op.target_organisation_id])).toEqual([
      ['algapay_cash_correction', 'connection-a', 'organisation-a'],
      ['algapay_spendable_credit', 'connection-a', 'organisation-a'],
    ]);
    const [cash, credit] = ops.map(op => op.payload);
    expect(cash).toMatchObject({ cash: { amountMinor: 10000 }, priceReductionMinor: 10000, taxReductionMinor: 1001,
      availableCreditCreatedMinor: 0, components: [{ grossMinor: 10000, discountedBaseMinor: 8999, discountMinor: 501,
        taxComponents: [{ amount: 1001 }], accountingDimensions: { pricing: 'inclusive', revenueAccountId: 'sales' },
      }] });
    expect(credit).toMatchObject({ cash: null, priceReductionMinor: 5000, taxReductionMinor: 500,
      availableCreditCreatedMinor: 5000, creditNoteInvoiceId: f.issuance!.creditNoteInvoiceId,
      creditTrackingId: f.issuance!.creditTrackingId,
      components: [{ grossMinor: 5000, discountedBaseMinor: 4500, discountMinor: 250, taxComponents: [{ amount: 500 }] }],
    });
    expect(cash.components[0].componentId).toBe(credit.components[0].componentId);
    const [stored] = await f.ledger.components().findMany({ adjustment_id: f.adjustment.adjustment_id });
    for (const [payloadKey, storedKey] of [
      ['grossMinor', 'gross_minor'], ['discountedBaseMinor', 'discounted_base_minor'],
      ['discountMinor', 'discount_minor'], ['taxMinor', 'tax_minor'],
    ] as const) {
      expect(cash.components[0][payloadKey] + credit.components[0][payloadKey]).toBe(Number(stored[storedKey]));
    }
    expect(f.payment.fee_amount).toBeGreaterThan(0);
    expect(cash.fees).toMatchObject([{ kind: 'processing', amountMinor: f.payment.fee_amount,
      transactionId: f.adjustment.source_transaction_id }]);
    const netCash = (await f.payments()).reduce((total, row) => total + Number(row.amount), 0);
    expect(netCash).toBe(40000);
    const invoice = await f.invoice();
    const due = computeBalanceDue({
      totalAmount: Number(invoice.total_amount), creditApplied: Number(invoice.credit_applied), totalPaid: netCash,
    });
    expect(due).toBe(0);
    expect(Number((await f.credits()).find(row => row.credit_id === f.issuance!.creditTrackingId)!.remaining_amount)).toBe(5000);
    const noteIds = [cash.creditNoteInvoiceId, credit.creditNoteInvoiceId, f.invoiceId];
    expect(await findAdjustmentCreditNotes(db, f.tenant, noteIds))
      .toEqual(new Set(noteIds.slice(0, 2)));

    accountingXero.set(f.tenant, {
      'connection-a': { connectionId: 'connection-a', xeroTenantId: 'organisation-b' },
    });
    await f.engine.repairFromSnapshot(f.tenant, f.connectionId);
    const effect = (await f.ledger.effects().findOne({ effect_id: f.issuance!.effectId }))!;
    // Even a direct queue replay after a status change must return the original identity.
    await db('accounting_sync_operations').where({ tenant: f.tenant, op_id: ops[1].op_id }).update({ status: 'done' });
    const reconnected = await prepareAdjustmentAccounting(f.tenant);
    expect(await db.transaction(trx => queueAdjustmentAccounting(trx, {
      adjustment: f.adjustment, effect, kind: 'algapay_spendable_credit',
    }, reconnected))).toMatchObject({ operationId: ops[1].op_id });
    await db('accounting_sync_operations').where({ tenant: f.tenant, op_id: ops[1].op_id }).update({ status: 'pending' });
    expect(await adjustmentAccounting(f.tenant)).toEqual(ops);

    const providerCall = vi.fn(async () => { throw new Error('Unexpected provider call'); });
    const result = await runAccountingSyncCycle({
      knex: db, tenantId: f.tenant, adapterType: 'xero', targetRealm: 'connection-a', force: true,
      adapter: {
        type: 'xero', capabilities: () => ({}), transform: providerCall, deliver: providerCall,
        providerOperations: providerCall, fetchChanges: providerCall,
      } as unknown as AccountingExportAdapter,
    });
    expect(result).toMatchObject({ status: 'succeeded', stats: { opsProcessed: 0, opsFailed: 0 } });
    expect(providerCall).not.toHaveBeenCalled();
    expect(await adjustmentAccounting(f.tenant)).toEqual(ops.map(op => ({
      ...op, last_error: 'blocked: original_accounting_destination_changed',
    })));
    reportS20Evidence('successful split and reconnect', {
      storedEffects: [cash, credit].map(payload => {
        const { grossMinor, discountedBaseMinor, discountMinor, taxMinor, accountingDimensions } = payload.components[0];
        return {
          grossMinor, discountedBaseMinor, discountMinor, taxMinor, accountingDimensions,
          cashMinor: payload.cash?.amountMinor ?? 0, availableCreditMinor: payload.availableCreditCreatedMinor,
          processingFeeMinor: payload.fees[0]?.amountMinor,
        };
      }),
      netCash, due, consumedCorrectionMinor: Number(invoice.credit_applied),
      storedDestinations: ops.map(op => [op.target_realm, op.target_organisation_id]),
      postReconnectCandidates: reconnected?.candidates, providerCalls: providerCall.mock.calls.length,
    });

    // Generic export still works for the original invoice, while neither note
    // can turn into a second credit memo.
    await updateAccountingSyncSettings(db, f.tenant, { autoSyncEnabled: true });
    connectedQboByTenant.set(f.tenant, 'generic-realm');
    for (const noteId of noteIds) await enqueueInvoiceAutoExport(db, f.tenant, noteId);
    expect(await db('accounting_sync_operations').where({ tenant: f.tenant }).whereNull('algapay_effect_id'))
      .toMatchObject([{ operation: 'export_invoice', alga_entity_id: f.invoiceId }]);
  }, 30_000);

  it('T024 validates the queued payment reference and exports the original $500 sale and settlement once for a $100 cash and $50 credit split', async () => {
    const f = await adjustmentFixture(50000, 10000, 'split', false, 'qbo');
    const refund = await f.providerRefund();
    await f.ack(refund);
    await f.engine.pollEvents(f.tenant, f.connectionId);
    const scope = { knex: db, tenantId: f.tenant, adapterType: 'quickbooks_online', targetRealm: 'company-a' };
    const ops = () => db('accounting_sync_operations').where({ tenant: f.tenant }).whereNull('algapay_effect_id');
    const ledger = new SyncMappingLedger(db, f.tenant, scope.adapterType);
    const map = (algaEntityType: string, algaEntityId: string, externalEntityId: string) =>
      ledger.insert({ algaEntityType, algaEntityId, externalEntityId, targetRealm: scope.targetRealm });
    await updateAccountingSyncSettings(db, f.tenant, {
      autoSyncEnabled: true, autoSyncStartDate: '2020-01-01', defaultRealm: 'company-a',
    });
    await map('client', f.clientId, 'customer-original');
    const before = await adjustmentAccounting(f.tenant);
    expect(before.map(op => op.payload.confirmedAmountMinor)).toEqual([10000, 5000]);
    const refundPayment = before[0].payload.cash.paymentId;
    const cashNote = before[0].payload.creditNoteInvoiceId;
    const creditNote = before[1].payload.creditNoteInvoiceId;
    const repo = new SyncOperationsRepository(db);
    const queueGeneric = (operation: 'record_payment' | 'apply_credit' | 'export_credit_memo',
      algaEntityType: string, algaEntityId: string, payload?: Record<string, unknown>) => repo.enqueue({
      tenant: f.tenant, adapterType: scope.adapterType, targetRealm: scope.targetRealm,
      operation, algaEntityType, algaEntityId, payload,
    });
    // Existing queued work is suppressed even if it bypassed the producers.
    await queueGeneric('record_payment', 'invoice_payment', refundPayment);
    await queueGeneric('export_credit_memo', 'invoice', cashNote);
    await queueGeneric('apply_credit', 'credit_allocation', before[0].payload.consumedCorrection.allocationId, {
      creditNoteInvoiceId: cashNote, targetInvoiceId: f.invoiceId, amountCents: 10000,
    });

    expect(await planAdjustmentSync(scope, false)).toMatchObject({ work: expect.any(Array) });
    const concurrent = await Promise.all([planAdjustmentSync(scope), planAdjustmentSync(scope)]);
    expect(concurrent.map(plan => plan?.work), `edition=${process.env.EDITION}`).toMatchObject([
      [{ state: 'waiting', reason: 'awaiting_original_invoice_mapping' },
        { state: 'waiting', reason: 'awaiting_original_invoice_mapping' }],
      [{ state: 'waiting', reason: 'awaiting_original_invoice_mapping' },
        { state: 'waiting', reason: 'awaiting_original_invoice_mapping' }],
    ]);
    expect(await ops().where({ operation: 'export_invoice' })).toMatchObject([{ alga_entity_id: f.invoiceId }]);

    const recordPayment = vi.fn(async () => ({ externalPaymentId: 'payment-original', syncToken: '1' }));
    const executeBatch = vi.fn(async (batchId: string) => {
      const lines = await db('accounting_export_lines').where({ tenant: f.tenant, batch_id: batchId });
      expect(lines).toMatchObject([{ document_id: f.invoiceId, currency_code: 'USD' }]);
      expect(Number(lines[0].amount_cents)).toBe(50000);
      const invoice = await f.invoice();
      expect([invoice.subtotal, invoice.tax, invoice.total_amount, invoice.credit_applied].map(Number))
        .toEqual([45000, 5000, 50000, 10000]);
      await map('invoice', f.invoiceId, 'invoice-original');
      return { deliveredEntityIds: [f.invoiceId], failedEntities: [] };
    });
    connectedQboByTenant.set(f.tenant, 'company-a');
    const service = vi.spyOn(AccountingExportService.prototype, 'executeBatch').mockImplementation(executeBatch);
    let changes: AccountingExternalChange[] = [];
    const fetchChanges = vi.fn(async () => ({
      changes, fetchedAt: '2026-12-30T00:00:00.000Z', truncated: false,
    }));
    let supportsOutboundPayment = true;
    const adapter = {
      type: scope.adapterType, capabilities: () => ({ supportsOutboundPayment, supportsChangePolling: true }),
      fetchChanges,
      providerOperations: async () => ({ recordPayment, readDocument: async () => ({ externalId: 'invoice-original' }) }),
    } as unknown as AccountingExportAdapter;
    const cycle = (conn = db) => runAccountingSyncCycle({ ...scope, knex: conn, adapter });
    try {
      expect(await cycle()).toMatchObject({ status: 'succeeded', stats: { opsProcessed: 1, opsFailed: 0 } });
      expect(recordPayment).not.toHaveBeenCalled();
      expect(await adjustmentAccounting(f.tenant)).toMatchObject([
        { status: 'pending', attempts: 0, last_error: 'waiting: awaiting_original_payment_mapping' },
        { status: 'pending', attempts: 0, last_error: 'waiting: awaiting_original_payment_mapping' },
      ]);

      const sourceReference = f.source.reference_number;
      expect(sourceReference).toEqual(expect.any(String));
      const paymentQueue = () => ops().where({ operation: 'record_payment', alga_entity_id: f.source.payment_id });
      const pending = await repo.enqueue({
        tenant: f.tenant, adapterType: scope.adapterType, targetRealm: scope.targetRealm,
        operation: 'record_payment', algaEntityType: 'invoice_payment', algaEntityId: f.source.payment_id,
        payload: {
          invoiceId: f.invoiceId, amountCents: 50000, currencyCode: 'USD',
          provider: 'algapay', referenceNumber: 'another-payment-reference',
        },
      });
      const expectPending = async (reason: string) => {
        expect(await paymentQueue()).toMatchObject([{ op_id: pending.op_id, status: 'pending', attempts: 0 }]);
        expect(await adjustmentAccounting(f.tenant)).toEqual(before.map(op => ({ ...op, last_error: reason })));
        expect(await ledger.findByAlgaId('invoice_payment', f.source.payment_id, scope.targetRealm)).toBeFalsy();
      };
      await cycle();
      expect(recordPayment).not.toHaveBeenCalled();
      await expectPending('blocked: original_payment_export_payload_mismatch');

      const sourcePayment = () => f.payments().where({ payment_id: f.source.payment_id });
      await sourcePayment().update({ reference_number: null });
      await cycle();
      expect(recordPayment).not.toHaveBeenCalled();
      await expectPending('blocked: missing_original_payment_export_evidence');
      await sourcePayment().update({ reference_number: sourceReference });

      const { payload } = await paymentQueue().first();
      await paymentQueue().update({ payload: { ...payload, referenceNumber: sourceReference } });
      supportsOutboundPayment = false;
      await cycle();
      expect(recordPayment).not.toHaveBeenCalled();
      await expectPending('waiting: awaiting_original_payment_mapping');

      supportsOutboundPayment = true;
      const restarted = await createTestDbConnection({ databaseName, recreate: false, runSeeds: false });
      try {
        expect(await cycle(restarted)).toMatchObject({ status: 'succeeded', stats: { opsProcessed: 1, opsFailed: 0 } });
      } finally {
        await restarted.destroy();
      }
      expect(recordPayment.mock.calls).toEqual([[expect.objectContaining({
        amountCents: 50000, currency: 'USD', externalInvoiceId: 'invoice-original', externalCustomerId: 'customer-original',
        reference: sourceReference,
      })]]);
      expect(await paymentQueue()).toMatchObject([{ op_id: pending.op_id, status: 'done' }]);
      expect(await ledger.findByAlgaId('invoice_payment', f.source.payment_id, scope.targetRealm)).toMatchObject({
        external_entity_id: 'payment-original', metadata: { reference: sourceReference },
      });
      expect(await adjustmentAccounting(f.tenant)).toEqual(before);
      const ready = await planAdjustmentDelivery(scope, false, true);
      expect(ready.work).toEqual(expect.arrayContaining([
        expect.objectContaining({ step: 'correction', state: 'ready', remoteIds: {
          invoice: 'invoice-original', customer: 'customer-original', payment: 'payment-original',
        } }),
        expect.objectContaining({ step: 'cash_note_refund', state: 'waiting', reason: 'awaiting_cash_note_mapping' }),
      ]));
      await map('invoice', cashNote, 'cash-note-original');
      expect((await planAdjustmentDelivery(scope, false, true)).work).toEqual(expect.arrayContaining([
        expect.objectContaining({ step: 'cash_note_refund', state: 'ready', remoteIds: expect.objectContaining({
          cashNote: 'cash-note-original',
        }) }),
      ]));

      await enqueueInvoiceAutoExport(db, f.tenant, creditNote);
      await enqueueExternalPaymentPush(db, f.tenant, {
        paymentId: refundPayment, invoiceId: f.invoiceId, amountCents: -10000, provider: 'algapay', referenceNumber: 'refund',
      });
      await enqueueCreditApplication(db, f.tenant, {
        allocationId: randomUUID(), creditNoteInvoiceId: cashNote, targetInvoiceId: f.invoiceId, amountCents: 10000,
      }, { shouldEnqueue: true, realm: scope.targetRealm });
      expect(await ops().where({ status: 'skipped' })).toHaveLength(3);
      expect(await ops()).toHaveLength(5);

      const paymentEcho = {
        entityType: 'Payment', externalId: 'confirmed-cash-correction', deleted: false, syncToken: '2',
        normalized: {
          reference: 'fixture-echo', currency: 'USD', totalCents: 10000, isCreditApplication: false,
          allocations: [{ externalInvoiceId: 'invoice-original', amountCents: 10000 }],
        },
      } satisfies AccountingExternalChange;
      await ledger.insert({
        algaEntityType: 'algapay_adjustment_effect', algaEntityId: before[0].algapay_effect_id,
        externalEntityId: paymentEcho.externalId, targetRealm: scope.targetRealm,
        metadata: { organisationId: 'company-a', entityType: 'Payment', syncToken: '2' },
      });
      const edited = { ...paymentEcho, syncToken: '3' };
      const deleted = { ...paymentEcho, deleted: true };
      expect(await filterAdjustmentEchoes(scope, [paymentEcho, edited, deleted])).toEqual([]);
      expect(await filterAdjustmentEchoes({ ...scope, targetRealm: 'company-b' }, [paymentEcho])).toEqual([paymentEcho]);
      expect(await filterAdjustmentEchoes({ ...scope, adapterType: 'xero' }, [paymentEcho])).toEqual([paymentEcho]);
      changes = [paymentEcho];
      const payments = await f.payments();
      const credits = await f.credits();
      const allocations = () => db('credit_allocations').where({ tenant: f.tenant }).orderBy('allocation_id');
      const beforeAllocations = await allocations();
      expect(await cycle()).toMatchObject({ status: 'succeeded', stats: { paymentsApplied: 0, opsProcessed: 0, opsFailed: 0 } });
      expect(await f.payments()).toEqual(payments);
      expect(await f.credits()).toEqual(credits);
      expect(await allocations()).toEqual(beforeAllocations);
      expect(await ops()).toHaveLength(5);
      expect(await db('accounting_sync_cycles').where({ tenant: f.tenant, status: 'succeeded' }).first())
        .toMatchObject({ cursor_after: expect.any(Date) });
      expect(executeBatch).toHaveBeenCalledTimes(1);
      expect(recordPayment).toHaveBeenCalledTimes(1);
      expect(await f.cashCommands()).toHaveLength(1);
    } finally {
      service.mockRestore();
    }
  }, 30_000);

  it('T024 blocks reversed original payment mappings without queuing a replacement', async () => {
    const f = await adjustmentFixture(50000, 10000, 'split', false, 'qbo');
    const scope = { knex: db, tenantId: f.tenant, adapterType: 'quickbooks_online', targetRealm: 'company-a' };
    const ledger = new SyncMappingLedger(db, f.tenant, scope.adapterType);
    await ledger.insert({
      algaEntityType: 'client', algaEntityId: f.clientId, externalEntityId: 'customer', targetRealm: scope.targetRealm,
    });
    await ledger.insert({
      algaEntityType: 'invoice', algaEntityId: f.invoiceId, externalEntityId: 'invoice', targetRealm: scope.targetRealm,
    });
    const original = await ledger.insert({
      algaEntityType: 'invoice_payment', algaEntityId: f.source.payment_id,
      externalEntityId: 'deleted-payment', targetRealm: scope.targetRealm,
    });
    expect((await planAdjustmentSync(scope))?.work).toMatchObject([{ step: 'correction', state: 'ready' }]);

    const recordPayment = vi.fn();
    const adapter = {
      capabilities: () => ({ supportsOutboundPayment: true, supportsChangePolling: true }),
      fetchChanges: async () => ({
        changes: [{ entityType: 'Payment', externalId: 'deleted-payment', deleted: true }],
        fetchedAt: '2026-12-30T00:01:00.000Z', truncated: false,
      }),
      providerOperations: async () => ({ recordPayment }),
    } as unknown as AccountingExportAdapter;
    expect(await runAccountingSyncCycle({ ...scope, adapter, force: true })).toMatchObject({
      status: 'succeeded', stats: { paymentsReversed: 1, opsProcessed: 0 },
    });
    expect(await ledger.findByAlgaId('invoice_payment', f.source.payment_id, scope.targetRealm)).toMatchObject({
      id: original.id, sync_status: 'reversed', metadata: { deleted: true }, deleted_at: null,
    });

    for (const marker of [
      { syncStatus: 'reversed', metadata: {} },
      { syncStatus: 'synced', metadata: { deleted: true } },
    ]) {
      await ledger.update(original.id, marker);
      expect((await planAdjustmentSync(scope))?.work).toMatchObject([{
        state: 'blocked', reason: 'original_payment_mapping_requires_resolution',
      }]);
    }
    expect(await adjustmentAccounting(f.tenant)).toMatchObject([{
      status: 'pending', attempts: 0, last_error: 'blocked: original_payment_mapping_requires_resolution',
    }]);
    expect(await db('accounting_sync_operations').where({ tenant: f.tenant, operation: 'record_payment' })).toEqual([]);
    expect(recordPayment).not.toHaveBeenCalled();
  }, 30_000);

  it('T024 defers a potential payment echo during credential failure and retries from the same cursor', async () => {
    const f = await adjustmentFixture(50000, 10000, 'split', false, 'qbo');
    const { invoiceId } = await createInvoice(f.tenant, { totalAmount: 50000 });
    const scope = { knex: db, tenantId: f.tenant, adapterType: 'quickbooks_online', targetRealm: 'company-a' };
    const ledger = new SyncMappingLedger(db, f.tenant, scope.adapterType);
    const [effect] = await adjustmentAccounting(f.tenant);
    await ledger.insert({
      algaEntityType: 'invoice', algaEntityId: invoiceId, externalEntityId: 'unpaid-invoice', targetRealm: scope.targetRealm,
    });
    await ledger.insert({
      algaEntityType: 'algapay_adjustment_effect', algaEntityId: effect.algapay_effect_id,
      externalEntityId: 'adjustment-echo', targetRealm: scope.targetRealm,
      metadata: { organisationId: 'company-a', entityType: 'Payment', syncToken: '2' },
    });

    let changes: AccountingExternalChange[] = [];
    let fetchedAt = '2026-12-30T00:00:00.000Z';
    const fetchChanges = vi.fn(async (_tenant: string, _since: string) => ({ changes, fetchedAt, truncated: false }));
    const adapter = {
      capabilities: () => ({ supportsChangePolling: true }), fetchChanges,
    } as unknown as AccountingExportAdapter;
    const cycle = () => runAccountingSyncCycle({ ...scope, adapter, force: true });
    expect(await cycle()).toMatchObject({ status: 'succeeded' });
    fetchedAt = '2026-12-30T00:10:00.000Z';
    const echo: AccountingExternalChange = {
      entityType: 'Payment', externalId: 'adjustment-echo', deleted: false, syncToken: '2',
      normalized: {
        reference: 'adjustment-echo', currency: 'USD', totalCents: 10000, isCreditApplication: false,
        allocations: [{ externalInvoiceId: 'unpaid-invoice', amountCents: 10000 }],
      },
    };
    changes = [echo];
    const payments = () => db('invoice_payments').where({ tenant: f.tenant, invoice_id: invoiceId });
    const outbound = () => db('accounting_sync_operations').where({ tenant: f.tenant }).whereNull('algapay_effect_id');

    unavailableQbo.add(f.tenant);
    try {
      const failed = await cycle();
      expect(failed).toMatchObject({ status: 'failed', error: expect.stringContaining('potential AlgaPay adjustment echo') });
      expect(await db('accounting_sync_cycles').where({ tenant: f.tenant, cycle_id: failed.cycleId }).first())
        .toMatchObject({ cursor_before: new Date('2026-12-30T00:00:00.000Z'), cursor_after: null });
      expect(await payments()).toEqual([]);
      expect(await outbound()).toEqual([]);
    } finally {
      unavailableQbo.delete(f.tenant);
    }

    // An unrelated remote payment on the same open invoice still posts.
    changes = [echo, {
      ...echo, externalId: 'ordinary-payment',
      normalized: {
        reference: 'ordinary-payment', currency: 'USD', totalCents: 1000, isCreditApplication: false,
        allocations: [{ externalInvoiceId: 'unpaid-invoice', amountCents: 1000 }],
      },
    }];
    const recovered = await cycle();
    expect(recovered).toMatchObject({ status: 'succeeded', stats: { paymentsApplied: 1 } });
    expect(fetchChanges.mock.calls[2][1]).toBe(fetchChanges.mock.calls[1][1]);
    expect(await db('accounting_sync_cycles').where({ tenant: f.tenant, cycle_id: recovered.cycleId }).first())
      .toMatchObject({ cursor_after: new Date(fetchedAt) });
    const posted = await payments();
    expect(posted).toMatchObject([{ reference_number: 'ordinary-payment' }]);
    expect(Number(posted[0].amount)).toBe(1000);
    expect(await outbound()).toEqual([]);
  }, 30_000);

  it('T024 still drains ordinary invoices and payments when adjustment dependency planning fails', async () => {
    const f = await adjustmentFixture(50000, 10000, 'split', false, 'qbo');
    const scope = { knex: db, tenantId: f.tenant, adapterType: 'quickbooks_online', targetRealm: 'company-a' };
    const ledger = new SyncMappingLedger(db, f.tenant, scope.adapterType);
    const ordinarySale = await createInvoice(f.tenant, { totalAmount: 5000 });
    const ordinarySettlement = await createInvoice(f.tenant, { totalAmount: 5000 });
    await db('invoice_charges').insert({
      tenant: f.tenant, invoice_id: ordinarySale.invoiceId, description: 'Ordinary service',
      quantity: 1, unit_price: 5000, net_amount: 5000, tax_amount: 0, total_price: 5000,
    });
    const [{ payment_id: paymentId }] = await db('invoice_payments').insert({
      tenant: f.tenant, invoice_id: ordinarySettlement.invoiceId, amount: 5000, payment_method: 'stripe',
      reference_number: 'ordinary-settlement',
    }).returning('payment_id');
    await ledger.insert({
      algaEntityType: 'invoice', algaEntityId: ordinarySettlement.invoiceId,
      externalEntityId: 'ordinary-invoice', targetRealm: scope.targetRealm,
    });
    await ledger.insert({
      algaEntityType: 'client', algaEntityId: ordinarySettlement.clientId,
      externalEntityId: 'ordinary-client', targetRealm: scope.targetRealm,
    });
    const repo = new SyncOperationsRepository(db);
    const route = { tenant: f.tenant, adapterType: scope.adapterType, targetRealm: scope.targetRealm };
    const queueInvoice = (invoiceId: string) => repo.enqueue({
      ...route, operation: 'export_invoice', algaEntityType: 'invoice', algaEntityId: invoiceId,
    });
    const queuePayment = (id: string, invoiceId: string, amountCents: number, provider: string) => repo.enqueue({
      ...route, operation: 'record_payment', algaEntityType: 'invoice_payment', algaEntityId: id,
      payload: { invoiceId, amountCents, provider, currencyCode: 'USD', referenceNumber: 'ordinary-settlement' },
    });
    // Existing generic operations do not carry an adjustment marker.
    const heldInvoice = await queueInvoice(f.invoiceId);
    const heldPayment = await queuePayment(f.source.payment_id, f.invoiceId, 50000, 'algapay');
    const allowedInvoice = await queueInvoice(ordinarySale.invoiceId);
    const allowedPayment = await queuePayment(paymentId, ordinarySettlement.invoiceId, 5000, 'stripe');
    const adjustment = await adjustmentAccounting(f.tenant);
    connectedQboByTenant.set(f.tenant, scope.targetRealm);
    const executeBatch = vi.spyOn(AccountingExportService.prototype, 'executeBatch').mockImplementation(async batchId => {
      expect(await db('accounting_export_lines').where({ tenant: f.tenant, batch_id: batchId }))
        .toMatchObject([{ document_id: ordinarySale.invoiceId }]);
      return { deliveredLines: [], deliveredEntityIds: [ordinarySale.invoiceId], failedEntities: [] };
    });
    const recordPayment = vi.fn(async () => ({ externalPaymentId: 'ordinary-payment', syncToken: '1' }));
    const adapter = {
      capabilities: () => ({ supportsOutboundPayment: true }),
      providerOperations: async () => ({ recordPayment, readDocument: async () => ({ externalId: 'ordinary-invoice' }) }),
    } as unknown as AccountingExportAdapter;
    // The first transaction in this cycle is the planner's original-invoice lock.
    const transaction = vi.spyOn(db, 'transaction').mockRejectedValueOnce(new Error('Synthetic dependency read failure'));
    try {
      expect(await runAccountingSyncCycle({ ...scope, adapter, force: true })).toMatchObject({
        status: 'succeeded', stats: { opsProcessed: 2, opsFailed: 0 },
      });
      expect(transaction).toHaveBeenCalled();
      expect(executeBatch).toHaveBeenCalledTimes(1);
      expect(recordPayment).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        externalInvoiceId: 'ordinary-invoice', amountCents: 5000,
      }));
      const operations = await db('accounting_sync_operations').where({ tenant: f.tenant });
      const byId = new Map(operations.map(op => [op.op_id, op]));
      for (const op of [heldInvoice, heldPayment]) {
        expect(byId.get(op.op_id)).toMatchObject({ status: 'pending', attempts: 0 });
      }
      for (const op of [allowedInvoice, allowedPayment]) {
        expect(byId.get(op.op_id)).toMatchObject({ status: 'done', attempts: 0 });
      }
      expect(await adjustmentAccounting(f.tenant)).toEqual(adjustment);
    } finally {
      transaction.mockRestore();
      executeBatch.mockRestore();
    }
  }, 30_000);

  it.each(['community', 'ee'])('T024 fulfills a disconnected split in %s without accounting work', async edition => {
    process.env.EDITION = edition;
    try {
      const f = await adjustmentFixture(50000, 10000, 'split');
      const refund = await f.providerRefund();
      await f.ack(refund);
      await f.engine.pollEvents(f.tenant, f.connectionId);
      await expectBalances(f, 40000, 10000, 6234);
      expect(Number((await f.credits()).find(row => row.refund_origin_leg_id)?.remaining_amount)).toBe(5000);
      expect(await db('accounting_sync_operations').where({ tenant: f.tenant })).toEqual([]);
      expect(await db('tenant_external_entity_mappings').where({ tenant: f.tenant })).toEqual([]);
      expect(await f.cashCommands()).toHaveLength(1);
    } finally {
      process.env.EDITION = 'ee';
    }
  }, 30_000);

  it('T024 blocks excluded originals, missing eligibility and incompatible destination evidence', async () => {
    const f = await adjustmentFixture(50000, 10000, 'split', false, 'qbo');
    const scope = { knex: db, tenantId: f.tenant, adapterType: 'quickbooks_online', targetRealm: 'company-a' };
    const invoiceQuery = () => db('invoices').where({ tenant: f.tenant, invoice_id: f.invoiceId });
    const assertBlocked = async (reason: string) => {
      expect((await planAdjustmentSync(scope))?.work).toMatchObject([{ state: 'blocked', reason }]);
      expect(await adjustmentAccounting(f.tenant)).toMatchObject([{
        status: 'pending', attempts: 0, last_error: `blocked: ${reason}`,
        target_realm: 'company-a', target_organisation_id: 'company-a',
      }]);
      expect(await db('accounting_sync_operations').where({ tenant: f.tenant })).toHaveLength(1);
    };
    await updateAccountingSyncSettings(db, f.tenant, { autoSyncEnabled: true });
    await assertBlocked('missing_original_invoice_eligibility_evidence');
    await updateAccountingSyncSettings(db, f.tenant, { autoSyncStartDate: '2099-01-01' });
    await assertBlocked('original_invoice_predates_accounting_cutoff');
    await updateAccountingSyncSettings(db, f.tenant, { autoSyncStartDate: '2020-01-01' });
    await invoiceQuery().update({ status: 'cancelled' });
    await assertBlocked('original_invoice_excluded_from_auto_export');
    await invoiceQuery().update({ status: 'paid' });
    const foreign = await createTenant(db, 'Mismatch fixture');
    await new SyncMappingLedger(db, foreign, scope.adapterType).insert({
      algaEntityType: 'invoice', algaEntityId: f.invoiceId, externalEntityId: 'foreign', targetRealm: 'company-a',
    });
    expect((await planAdjustmentSync(scope))?.work).toMatchObject([{ state: 'waiting', reason: 'awaiting_original_customer_mapping' }]);
    const ledger = new SyncMappingLedger(db, f.tenant, 'xero');
    await ledger.insert({
      algaEntityType: 'invoice', algaEntityId: f.invoiceId, externalEntityId: 'wrong-provider', targetRealm: 'company-a',
    });
    await assertBlocked('original_invoice_mapping_requires_resolution');
    await db('tenant_external_entity_mappings').where({
      tenant: f.tenant, alga_entity_id: f.invoiceId, integration_type: 'xero',
    }).delete();
    await new SyncMappingLedger(db, f.tenant, 'quickbooks_online').insert({
      algaEntityType: 'invoice', algaEntityId: f.invoiceId, externalEntityId: 'deliberately-unlinked', targetRealm: 'company-a',
    });
    await db('tenant_external_entity_mappings').where({
      tenant: f.tenant, alga_entity_id: f.invoiceId, integration_type: 'quickbooks_online',
    }).update({ deleted_at: db.fn.now() });
    await assertBlocked('original_invoice_mapping_requires_resolution');
    accountingQbo.set(f.tenant, 'company-b');
    await planAdjustmentSync({ ...scope, targetRealm: 'company-b' });
    await assertBlocked('original_accounting_destination_changed');
  }, 30_000);

  it('T024 derives stable credit application and restoration work behind both mappings', async () => {
    const f = await adjustmentFixture(50000, 10000, 'split', false, 'xero');
    const scope = { knex: db, tenantId: f.tenant, adapterType: 'xero', targetRealm: 'connection-a' };
    const ledger = new SyncMappingLedger(db, f.tenant, scope.adapterType);
    const map = (algaEntityType: string, algaEntityId: string, externalEntityId: string) =>
      ledger.insert({ algaEntityType, algaEntityId, externalEntityId, targetRealm: scope.targetRealm,
        metadata: { organisationId: 'organisation-a' } });
    const [issuance] = await adjustmentAccounting(f.tenant);
    const noteId = issuance.payload.creditNoteInvoiceId;
    await map('client', f.clientId, 'original-customer');
    await map('invoice', f.invoiceId, 'original-invoice');
    expect((await planAdjustmentSync(scope))?.work).toMatchObject([
      { state: 'waiting', reason: 'awaiting_original_payment_mapping' },
    ]);
    const original = () => db('accounting_sync_operations').where({
      tenant: f.tenant, operation: 'record_payment', alga_entity_id: f.source.payment_id,
    });
    const [queued] = await original();
    await new SyncOperationsRepository(db).markDone(f.tenant, queued.op_id);
    expect((await planAdjustmentSync(scope))?.work).toMatchObject([
      { state: 'waiting', reason: 'awaiting_original_payment_mapping' },
    ]);
    expect(await original()).toMatchObject([{ op_id: queued.op_id, status: 'done' }]);
    await map('invoice_payment', f.source.payment_id, 'original-payment');
    expect((await planAdjustmentSync(scope))?.work).toMatchObject([{ state: 'ready', step: 'correction' }]);
    expect(await adjustmentAccounting(f.tenant)).toEqual([issuance]);

    const targetInvoiceId = randomUUID();
    const txnId = randomUUID();
    const allocationId = randomUUID();
    const appliedAmount = 3000;
    const issuanceEffect = (await f.ledger.effects().findOne({ effect_id: issuance.algapay_effect_id }))!;
    const creditId = issuanceEffect.credit_tracking_id!;
    await db.transaction(async trx => {
      await trx('invoices').insert({
        tenant: f.tenant, invoice_id: targetInvoiceId, client_id: f.clientId, billing_profile_id: f.profileId,
        invoice_number: 'INV-CREDIT-DESTINATION', status: 'sent', invoice_date: host.clock.now(), due_date: host.clock.now(),
        finalized_at: host.clock.now(), currency_code: 'USD', total_amount: 50000, credit_applied: appliedAmount,
      });
      await trx('transactions').insert({
        tenant: f.tenant, transaction_id: txnId, invoice_id: targetInvoiceId, client_id: f.clientId,
        billing_profile_id: f.profileId, currency_code: 'USD', amount: -appliedAmount, type: 'credit_application',
        status: 'completed', metadata: { applied_credits: [{
          creditId, amount: appliedAmount, transactionId: issuanceEffect.transaction_id,
        }] },
      });
      await trx('credit_allocations').insert({
        tenant: f.tenant, allocation_id: allocationId, transaction_id: txnId, invoice_id: targetInvoiceId,
        billing_profile_id: f.profileId, amount: appliedAmount,
      });
      await algapayAdjustmentTables(trx, f.tenant).effects().insert({
        tenant: f.tenant, adjustment_id: issuanceEffect.adjustment_id, leg_id: issuanceEffect.leg_id,
        attempt_id: issuanceEffect.attempt_id, effect_kind: 'credit_application', source_effect_key: allocationId,
        credit_allocation_id: allocationId, transaction_id: txnId, amount_minor: appliedAmount,
      });
      await trx('credit_tracking').where({ tenant: f.tenant, credit_id: creditId })
        .update({ remaining_amount: 2000 });
      await reverseCreditApplicationsForInvoice(trx, f.tenant, targetInvoiceId, null, 'fixture');
    });
    const [application] = await f.ledger.effects().findMany({ effect_kind: 'credit_application' });
    const allocationWork = async () => (await planAdjustmentSync(scope))!.work.filter(item => item.allocationId);
    const bothWaiting = (reason: string) => ['credit_application', 'credit_restoration'].map(step => ({
      step, state: 'waiting', reason, allocationId, amountMinor: 3000, currency: 'USD', targetInvoiceId,
    }));
    expect(await allocationWork()).toMatchObject(bothWaiting('awaiting_credit_note_mapping'));
    await map('invoice', noteId, 'credit-note');
    expect(await allocationWork()).toMatchObject(bothWaiting('awaiting_destination_invoice_mapping'));
    await map('invoice', targetInvoiceId, 'destination-invoice');
    const planned = await allocationWork();
    expect(planned).toMatchObject([
      { step: 'credit_application', state: 'ready', reference: application.effect_id,
        remoteIds: { creditNote: 'credit-note', invoice: 'destination-invoice' } },
      { step: 'credit_restoration', state: 'waiting', reason: 'awaiting_credit_application_mapping',
        effectId: application.effect_id },
    ]);
    expect(await allocationWork()).toEqual(planned);
    await map('algapay_credit_application', application.effect_id, 'application');
    expect(await allocationWork()).toMatchObject([
      { step: 'credit_restoration', state: 'ready', reference: planned[1].reference, amountMinor: 3000,
        remoteIds: { creditNote: 'credit-note', invoice: 'destination-invoice', application: 'application' } },
    ]);
    await map('algapay_credit_restoration', application.effect_id, 'restoration');
    expect(await allocationWork()).toEqual([]);
    await db('tenant_external_entity_mappings').where({
      tenant: f.tenant, alga_entity_type: 'algapay_credit_application', alga_entity_id: application.effect_id,
    }).delete();
    expect(await allocationWork()).toMatchObject([{
      step: 'credit_application', state: 'blocked', reason: 'credit_application_mapping_requires_resolution',
    }]);
    expect(await db('accounting_sync_operations').where({ tenant: f.tenant })).toHaveLength(2);
  }, 30_000);

  function captureReconciliationEvidence(evidence: object) {
    if (process.env.S22_REVIEW_EVIDENCE === '1') console.info('S22_EVIDENCE', JSON.stringify(evidence));
  }

  async function reconciliationFixture(mode: 'split' | 'repayment', providerName: 'qbo' | 'xero' = 'qbo', creditMinor = 5000) {
    const amount = mode === 'split' ? 10000 : 7500;
    const f = await adjustmentFixture(50000, amount, mode, false, providerName, creditMinor);
    await f.ack(await f.providerRefund());
    await f.engine.pollEvents(f.tenant, f.connectionId);
    const scope = {
      knex: db, tenantId: f.tenant, adapterType: providerName === 'qbo' ? 'quickbooks_online' : 'xero',
      targetRealm: providerName === 'qbo' ? 'company-a' : 'connection-a',
    };
    const ledger = new SyncMappingLedger(db, f.tenant, scope.adapterType);
    const map = (type: string, id: string, remote: string) => ledger.insert({
      algaEntityType: type, algaEntityId: id, externalEntityId: remote, targetRealm: scope.targetRealm,
    });
    await map('client', f.clientId, 'original-customer');
    await map('invoice', f.invoiceId, 'original-invoice');
    await map('invoice_payment', f.source.payment_id, 'original-payment');
    const operations = await adjustmentAccounting(f.tenant) as AccountingSyncOperation[];
    const remote = new Map<string, AdjustmentAccountingRemoteRecord>();
    const writes: string[] = [];
    const lookups: string[] = [];
    const recordFor = ({ binding, step, reference, effectId }: AdjustmentAccountingStepRequest): AdjustmentAccountingRemoteRecord => ({
      binding, step, reference, effectId, remoteId: `remote-${reference}`, version: '1',
      entityType: step === 'correction' && mode === 'split' ? 'CreditMemo' : 'Payment',
    });
    const fixtureEconomics = (op: AccountingSyncOperation): AdjustmentAccountingEconomics => ({
      currency: 'USD', sourceInvoiceMinor: 50000, sourcePaymentMinor: 50000,
      effectMinor: op.operation === 'algapay_spendable_credit' ? creditMinor : amount,
      cashMovementMinor: op.operation === 'algapay_spendable_credit' ? 0 : -amount,
      taxReductionMinor: op.operation === 'algapay_spendable_credit' ? creditMinor / 10 : mode === 'split' ? 1001 : 0,
      revenueReductionMinor: op.operation === 'algapay_spendable_credit' ? creditMinor * 9 / 10 : mode === 'split' ? 8999 : 0,
      remainingCreditMinor: op.operation === 'algapay_spendable_credit' ? creditMinor : 0,
      openReceivablesMinor: { 'original-invoice': mode === 'repayment' ? 7500 : 0 },
    });
    const observedAmounts = new Map(operations.map(op => [op.op_id, fixtureEconomics(op)]));
    let unavailable = false;
    const inspectCreditApplication: NonNullable<AdjustmentAccountingProvider['inspectCreditApplication']> = async request => {
      const economics = observedAmounts.get(request.binding.operationId);
      const note = remote.get(request.binding.sourceEffectId);
      const { creditNote, invoice } = request.prerequisiteIds;
      const invoiceOpenMinor = economics?.openReceivablesMinor[invoice];
      if (unavailable || !economics || note?.remoteId !== creditNote ||
        invoiceOpenMinor === undefined || request.amountMinor === undefined) return;
      return {
        binding: request.binding,
        step: request.step, reference: request.reference, effectId: request.effectId,
        creditNoteId: creditNote, invoiceId: invoice, currency: economics.currency,
        availableCreditMinor: economics.remainingCreditMinor, invoiceOpenMinor, amountMinor: request.amountMinor,
        creditNoteVersion: note.version, invoiceVersion: '1', compatible: true,
      };
    };
    const provider: AdjustmentAccountingProvider = {
      cashNoteRefund: providerName === 'xero',
      supportsStep: () => true,
      lookup: async request => {
        lookups.push(request.reference);
        const record = remote.get(request.reference);
        return record ? { kind: 'found', record } : {
          kind: 'absent', binding: request.binding, step: request.step, reference: request.reference, effectId: request.effectId,
        };
      },
      inspectCreditApplication,
      write: async (request, creditEvidence) => {
        writes.push(request.reference);
        if (remote.has(request.reference)) return;
        if (request.step === 'credit_application') {
          const current = await inspectCreditApplication(request);
          if (!creditEvidence || !current || !isDeepStrictEqual(current, creditEvidence) ||
            !creditEvidence.compatible || creditEvidence.availableCreditMinor < creditEvidence.amountMinor ||
            creditEvidence.invoiceOpenMinor < creditEvidence.amountMinor) {
            throw new Error('Provider credit application precondition failed');
          }
          const economics = observedAmounts.get(request.binding.operationId)!;
          economics.remainingCreditMinor -= creditEvidence.amountMinor;
          economics.openReceivablesMinor[creditEvidence.invoiceId] -= creditEvidence.amountMinor;
        }
        remote.set(request.reference, recordFor(request));
      },
      observe: async ({ binding, records, sourceIds }) => {
        const current = records.map(record => remote.get(record.reference));
        const economics = observedAmounts.get(binding.operationId);
        if (unavailable || !economics || current.some(record => !record)) return;
        return { binding, sourceIds, records: current as AdjustmentAccountingRemoteRecord[], economics };
      },
    };
    const run = (conn = db, current: AdjustmentAccountingProvider | null = provider) =>
      reconcileAdjustmentOperations({ ...scope, knex: conn }, readAdjustmentAccountingConnections, async () => current ?? undefined);
    const state = (op: AccountingSyncOperation) => readAdjustmentReconciliation(db, op, readAdjustmentAccountingConnections);
    const rows = () => db('algapay_accounting_reconciliations').where({ tenant: f.tenant });
    return { ...f, scope, operations, ledger, map, remote, provider, writes, lookups, recordFor, observedAmounts, run, state, rows,
      setUnavailable: (value: boolean) => { unavailable = value; } };
  }

  async function drawReconciliationCredit(f: Awaited<ReturnType<typeof reconciliationFixture>>, amountMinor = 5000) {
    const targetInvoiceId = randomUUID();
    await db('invoices').insert({
      tenant: f.tenant, invoice_id: targetInvoiceId, client_id: f.clientId, billing_profile_id: f.profileId,
      invoice_number: 'INV-NEXT', status: 'sent', invoice_date: host.clock.now(), due_date: host.clock.now(),
      finalized_at: host.clock.now(), currency_code: 'USD', total_amount: 50000, subtotal: 50000, tax: 0,
      credit_applied: 0, invoice_type: 'standard', is_manual: true,
    });
    await db('invoice_charges').insert({
      tenant: f.tenant, invoice_id: targetInvoiceId, description: 'Eligible service', is_manual: true,
      quantity: 1, unit_price: 50000, net_amount: 50000, total_price: 50000, tax_amount: 0,
    });
    await runWithTenant(f.tenant, () =>
      applyCreditToInvoiceInternal(f.tenant, f.user, f.clientId, targetInvoiceId, amountMinor));
    return targetInvoiceId;
  }

  /** "Void in AlgaPSA only", as the staff action runs it in Enterprise. */
  function voidAlgaOnly(f: { tenant: string; user: IUserWithRoles }, invoiceId: string) {
    vi.stubEnv('EDITION', 'ee');
    Object.assign(actionContext, { db, tenant: f.tenant, actor: f.user.user_id });
    return voidInvoiceInAlgaOnly(invoiceId, 'Wrongly linked');
  }

  /** Everything an Alga-only void writes: invoice, credit, mappings and queued work. */
  async function voidableState(tenant: string) {
    const rows = (table: string, key: string) => db(table).where({ tenant }).orderBy(key);
    return {
      invoices: await rows('invoices', 'invoice_id'),
      transactions: await rows('transactions', 'transaction_id'),
      credits: await rows('credit_tracking', 'credit_id'),
      allocations: await rows('credit_allocations', 'allocation_id'),
      mappings: await rows('tenant_external_entity_mappings', 'id'),
      operations: await rows('accounting_sync_operations', 'op_id'),
    };
  }

  async function expectAlgaOnlyVoidRefused(f: { tenant: string; user: IUserWithRoles }, invoiceId: string) {
    const before = await voidableState(f.tenant);
    expect(await voidAlgaOnly(f, invoiceId)).toMatchObject({
      success: false, messageKey: 'msp/invoicing:errors.void.algaPayCreditInAccounting',
    });
    expect(await voidableState(f.tenant)).toEqual(before);
    actionContext.db = null;
  }

  const invoiceStatus = async (tenant: string, invoiceId: string) =>
    (await db('invoices').where({ tenant, invoice_id: invoiceId }).first('status')).status as string;

  /**
   * The real QuickBooks adapter behind the real reconciliation engine, with the
   * stateful simulator as the company file.
   */
  async function qboAdjustmentFixture(
    options: {
      mode?: 'split' | 'repayment'; clearing?: 'setting' | 'payment' | 'none'; mapItem?: boolean; mapTax?: boolean;
      repaidMinor?: number;
    } = {},
  ) {
    const { mode = 'split', clearing = 'setting', mapItem = true, mapTax = true, repaidMinor = 7500 } = options;
    const serviceId = randomUUID();
    const f = await adjustmentFixture(
      50000, mode === 'split' ? 10000 : repaidMinor, mode, false, 'qbo', 5000, undefined, undefined, serviceId);
    await f.ack(await f.providerRefund());
    await f.engine.pollEvents(f.tenant, f.connectionId);
    const scope = { knex: db, tenantId: f.tenant, adapterType: 'quickbooks_online', targetRealm: 'company-a' };

    const sim = new QboSimulator({ realmId: 'company-a', now: () => new Date() });
    const createClient_ = vi.spyOn(QboClientService, 'create').mockResolvedValue(sim.client as never);
    restoreQboClient.push(() => createClient_.mockRestore());
    const customer = sim.seedCustomer({ name: 'Adjustment customer' });
    const account = sim.seedAccount({ name: 'AlgaPay clearing', accountType: 'Other Current Asset' });
    const receivable = sim.seedAccount({ name: 'Accounts Receivable', accountType: 'Accounts Receivable' });
    const sale = await sim.client.create('Invoice', {
      CustomerRef: { value: customer.Id }, CurrencyRef: { value: 'USD' },
      Line: [{ DetailType: 'SalesItemLineDetail', Amount: 500, SalesItemLineDetail: { ItemRef: { value: 'item-1' } } }],
    });
    const settlement = await sim.client.create('Payment', {
      CustomerRef: { value: customer.Id }, CurrencyRef: { value: 'USD' }, TotalAmt: 500,
      ...(clearing === 'payment' ? { DepositToAccountRef: { value: account.Id } } : {}),
      Line: [{ Amount: 500, LinkedTxn: [{ TxnId: sale.Id, TxnType: 'Invoice' }] }],
    });

    const ledger = new SyncMappingLedger(db, f.tenant, scope.adapterType);
    const map = (algaEntityType: string, algaEntityId: string, externalEntityId: string, metadata?: Record<string, unknown>) =>
      ledger.insert({ algaEntityType, algaEntityId, externalEntityId, targetRealm: scope.targetRealm, metadata });
    await map('client', f.clientId, customer.Id);
    await map('invoice', f.invoiceId, sale.Id);
    // The mapping an outbound payment push writes.
    await map('invoice_payment', f.source.payment_id, settlement.Id, {
      sync_token: settlement.SyncToken, pushed: true, origin: 'algapay',
      allocations: [{
        invoiceId: f.invoiceId, externalInvoiceId: sale.Id, amountCents: 50000, algaPaymentId: f.source.payment_id,
      }],
    });
    const mapItemCode = () => map('service', serviceId, 'item-1');
    const mapTaxCode = () => map('tax_code', 'TEST', 'TAX-CODE-1');
    if (mapItem) await mapItemCode();
    if (mapTax) await mapTaxCode();
    const setClearingSetting = () => updateAccountingSyncSettings(db, f.tenant, {
      depositAccountRef: { value: account.Id, name: account.Name },
    });
    if (clearing === 'setting') await setClearingSetting();

    const adapter = new QuickBooksOnlineAdapter();
    const provider = await adapter.adjustmentAccounting(f.tenant, scope.targetRealm);
    const operations = await adjustmentAccounting(f.tenant) as AccountingSyncOperation[];
    const [cash, credit] = operations;
    const run = () => reconcileAdjustmentOperations(scope, readAdjustmentAccountingConnections, async () => provider);
    const state = (op: AccountingSyncOperation) => readAdjustmentReconciliation(db, op, readAdjustmentAccountingConnections);
    const creates = vi.spyOn(sim.client, 'create');
    const voids = vi.spyOn(sim.client, 'voidPayment');
    const written = (type: string) => creates.mock.calls.filter(([entityType]) => entityType === type);
    const balance = (type: string, id: string) => Number(sim.entities(type).find(row => row.Id === id)!.Balance);

    /** A local $500 invoice drawing the credit, and its QuickBooks counterpart. */
    async function drawNext(mapped = true) {
      const invoiceId = await drawReconciliationCredit(f as never);
      const remote = await sim.client.create('Invoice', {
        CustomerRef: { value: customer.Id }, CurrencyRef: { value: 'USD' },
        Line: [{ DetailType: 'SalesItemLineDetail', Amount: 500, SalesItemLineDetail: { ItemRef: { value: 'item-1' } } }],
      });
      if (mapped) await map('invoice', invoiceId, remote.Id);
      return { invoiceId, remoteId: remote.Id as string };
    }
    const reverse = (invoiceId: string) => db.transaction(trx =>
      reverseCreditApplicationsForInvoice(trx, f.tenant, invoiceId, f.user.user_id, 'fixture'));
    const localBooks = async () => ({
      payments: await db('invoice_payments').where({ tenant: f.tenant }).orderBy('payment_id'),
      credits: await f.credits(),
      allocations: await db('credit_allocations').where({ tenant: f.tenant }).orderBy('allocation_id'),
      invoices: await db('invoices').where({ tenant: f.tenant }).orderBy('invoice_id'),
    });
    const cycle = () => runAccountingSyncCycle({ ...scope, adapter, force: true });

    return { ...f, scope, sim, customer, account, receivable, sale, settlement, map, mapItemCode, mapTaxCode, setClearingSetting,
      adapter, provider, operations, cash, credit, run, state, creates, voids, written, balance, drawNext, reverse,
      localBooks, cycle };
  }

  it('S23 books the worked split in QuickBooks, draws the credit once and reverses it once', async () => {
    const f = await qboAdjustmentFixture();
    await f.run();
    expect(await f.state(f.cash)).toMatchObject({ state: 'synced', evidence: { differences: [], observed: { economics: {
      effectMinor: 10000, cashMovementMinor: -10000, taxReductionMinor: 1001, revenueReductionMinor: 8999,
      remainingCreditMinor: 0, openReceivablesMinor: { [f.sale.Id]: 0 },
    } } } });
    expect(await f.state(f.credit)).toMatchObject({ state: 'synced', evidence: { differences: [], observed: { economics: {
      effectMinor: 5000, cashMovementMinor: 0, taxReductionMinor: 500, revenueReductionMinor: 4500,
      remainingCreditMinor: 5000, openReceivablesMinor: { [f.sale.Id]: 0 },
    } } } });
    const [refund, ...otherRefunds] = f.sim.entities('RefundReceipt');
    const [memo, ...otherMemos] = f.sim.entities('CreditMemo');
    expect([otherRefunds, otherMemos]).toEqual([[], []]);
    expect(refund).toMatchObject({
      TotalAmt: 100, DepositToAccountRef: { value: f.account.Id }, TxnTaxDetail: { TotalTax: 10.01 },
      Line: [{ Amount: 89.99, SalesItemLineDetail: { ItemRef: { value: 'item-1' }, TaxCodeRef: { value: 'TAX-CODE-1' } } }],
    });
    expect(memo).toMatchObject({ TotalAmt: 50, Balance: 50, TxnTaxDetail: { TotalTax: 5 }, Line: [{ Amount: 45 }] });
    expect(memo.PrivateNote).toContain(f.sale.Id);
    expect(memo.LinkedTxn).toBeUndefined();
    expect(f.settlement.TotalAmt - refund.TotalAmt).toBe(400);
    expect(f.balance('Invoice', f.sale.Id)).toBe(0);

    const next = await f.drawNext();
    await f.run();
    expect(await f.state(f.credit)).toMatchObject({ state: 'synced', evidence: { observed: { economics: {
      remainingCreditMinor: 0, openReceivablesMinor: { [f.sale.Id]: 0, [next.remoteId]: 45000 },
    } } } });
    expect(f.balance('Invoice', next.remoteId)).toBe(450);
    expect(f.balance('CreditMemo', memo.Id)).toBe(0);
    await f.run();
    expect(f.written('Payment')).toHaveLength(1);

    await f.reverse(next.invoiceId);
    await f.run();
    await f.run();
    expect(await f.state(f.credit)).toMatchObject({ state: 'synced', evidence: { differences: [], observed: { economics: {
      remainingCreditMinor: 5000, openReceivablesMinor: { [next.remoteId]: 50000 },
    } } } });
    expect(f.balance('Invoice', next.remoteId)).toBe(500);
    expect(f.balance('CreditMemo', memo.Id)).toBe(50);
    expect(f.voids).toHaveBeenCalledTimes(1);
    expect(f.written('RefundReceipt')).toHaveLength(1);
    expect(f.written('CreditMemo')).toHaveLength(1);
    expect(f.written('Payment')).toHaveLength(1);

    // The echo of every write imports without changing a local row, both for
    // settled steps and after a second poll replays them.
    await updateAccountingSyncSettings(db, f.tenant, { autoSyncEnabled: true });
    const before = await f.localBooks();
    for (let poll = 0; poll < 2; poll++) {
      expect(await f.cycle()).toMatchObject({ status: 'succeeded', stats: { paymentsApplied: 0, paymentsReversed: 0 } });
    }
    expect(await f.localBooks()).toEqual(before);
    expect(await f.state(f.cash)).toMatchObject({ state: 'synced' });
    expect(await f.state(f.credit)).toMatchObject({ state: 'synced' });
    expect(f.written('Payment')).toHaveLength(1);

    // A manual closure can name the voided application's restoration record.
    const application = f.sim.entities('Payment').find(row => /^Voided/.test(row.PrivateNote ?? ''))!;
    await f.sim.client.create('Payment', {
      CustomerRef: { value: f.customer.Id }, CurrencyRef: { value: 'USD' }, TotalAmt: 1,
      Line: [{ Amount: 1, LinkedTxn: [{ TxnId: next.remoteId, TxnType: 'Invoice' }] }],
    });
    await f.run();
    const review = await f.state(f.credit) as { state: string; revision: string };
    expect(review).toMatchObject({ state: 'review', reason: 'accounting_economics_mismatch' });
    expect(await closeAdjustmentReconciliation({
      scope: f.scope, operation: f.credit, provider: f.provider, reader: readAdjustmentAccountingConnections,
      revision: review.revision, reason: 'Accepted outside payment', reference: `void:${application.Id}`,
      operator: f.user.user_id, authorize: async () => true, admission: async () => true,
    })).toBe(true);
    expect(await f.state(f.credit)).toMatchObject({ state: 'manually_reconciled' });
  }, 120_000);

  it('S23 recovers a write QuickBooks accepted before a timeout, without writing again', async () => {
    const f = await qboAdjustmentFixture({ clearing: 'payment' });
    const real = (f.sim as unknown as { createEntity(type: string, data: unknown): unknown }).createEntity.bind(f.sim);
    let lost = false;
    const createEntity = vi.spyOn(f.sim as unknown as { createEntity(type: string, data: unknown): unknown }, 'createEntity')
      .mockImplementation((type, data) => {
        const entity = real(type, data);
        if (type === 'RefundReceipt' && !lost) {
          lost = true;
          // Reads fail too, so recovery has to happen on a later cycle.
          vi.spyOn(f.sim.client, 'query').mockRejectedValueOnce(new Error('timeout'));
          throw new Error('timeout');
        }
        return entity;
      });
    await f.run();
    expect(await f.state(f.cash)).toMatchObject({ state: 'review', reason: 'accounting_lookup_unavailable' });
    expect(await f.state(f.credit)).toMatchObject({ state: 'synced' });
    await f.run();
    expect(await f.state(f.cash)).toMatchObject({ state: 'synced', evidence: { differences: [] } });
    expect(f.written('RefundReceipt')).toHaveLength(1);
    expect(f.sim.entities('RefundReceipt')).toHaveLength(1);
    expect(f.sim.entities('RefundReceipt')[0].DepositToAccountRef).toEqual({ value: f.account.Id });
    createEntity.mockRestore();
  }, 60_000);

  it('S23 produces one effect from overlapping cycles and overlapping writes', async () => {
    const f = await qboAdjustmentFixture();
    await Promise.all([f.run(), f.run()]);
    await f.run();
    const next = await f.drawNext();
    await Promise.all([f.run(), f.run()]);
    await f.run();
    expect(await f.state(f.credit)).toMatchObject({ state: 'synced' });
    expect(f.sim.entities('RefundReceipt')).toHaveLength(1);
    expect(f.sim.entities('CreditMemo')).toHaveLength(1);

    // Workers that lost their lease can still deliver the same request.
    const intents = await db('algapay_accounting_evidence').where({ tenant: f.tenant, kind: 'write_started' });
    const counts = () => ['RefundReceipt', 'CreditMemo', 'Payment'].map(type => f.sim.entities(type).length);
    const before = counts();
    for (const { evidence, op_id } of intents.filter(row => row.evidence.step === 'correction')) {
      const op = f.operations.find(candidate => candidate.op_id === op_id)!;
      const request = {
        binding: evidence.binding, step: evidence.step, reference: evidence.reference, effectId: evidence.effectId,
        prerequisiteIds: evidence.prerequisiteIds, source: op.payload!,
      };
      await Promise.all([f.provider.write(request), f.provider.write(request)]);
    }
    expect(counts()).toEqual(before);

    await f.reverse(next.invoiceId);
    await Promise.all([f.run(), f.run()]);
    await f.run();
    expect(await f.state(f.credit)).toMatchObject({ state: 'synced' });
    expect(f.voids).toHaveBeenCalledTimes(1);
    expect(f.balance('Invoice', next.remoteId)).toBe(500);
  }, 90_000);

  it('S23 holds a credit QuickBooks applied by itself for review and leaves local books unchanged', async () => {
    const f = await qboAdjustmentFixture();
    await f.run();
    await updateAccountingSyncSettings(db, f.tenant, { autoSyncEnabled: true });
    f.sim.options.autoApplyCredits = true;
    const next = await f.drawNext(false);
    f.sim.options.autoApplyCredits = false;
    await f.map('invoice', next.invoiceId, next.remoteId);
    expect(f.balance('Invoice', next.remoteId)).toBe(450);
    const before = await f.localBooks();
    expect(await f.cycle()).toMatchObject({ status: 'succeeded', stats: { paymentsApplied: 0 } });
    expect(await f.localBooks()).toEqual(before);
    expect(f.written('Payment')).toHaveLength(0);
    expect(await f.state(f.credit)).toMatchObject({ state: 'review' });
    await f.run();
    expect(await f.state(f.credit)).toMatchObject({ state: 'review' });
    expect(f.written('Payment')).toHaveLength(0);
    expect(f.balance('Invoice', next.remoteId)).toBe(450);
  }, 60_000);

  it('S23 reviews a void made in QuickBooks until the local draw is reversed, then counts it once', async () => {
    const f = await qboAdjustmentFixture();
    await f.run();
    const next = await f.drawNext();
    await f.run();
    const application = f.sim.entities('Payment').find(row => row.TotalAmt === 0)!;
    await f.sim.client.voidPayment(application.Id, application.SyncToken);
    f.voids.mockClear();
    await f.run();
    expect(await f.state(f.credit)).toMatchObject({ state: 'review', reason: 'provider_evidence_unavailable_or_conflicting' });
    await f.reverse(next.invoiceId);
    await f.run();
    expect(await f.state(f.credit)).toMatchObject({ state: 'synced', evidence: { differences: [] } });
    expect(f.voids).not.toHaveBeenCalled();
    expect(f.written('Payment')).toHaveLength(1);
    expect(f.balance('Invoice', next.remoteId)).toBe(500);
  }, 60_000);

  it('S23 leaves ordinary QuickBooks polling unchanged and adds no memo reads to it', async () => {
    const f = await qboAdjustmentFixture();
    await f.run();
    const since = new Date(Date.now() - 60_000).toISOString();

    const customer = f.sim.seedCustomer({ name: 'Ordinary customer' });
    const invoice = f.sim.seedInvoice({ customerId: customer.Id, amountCents: 10000 });
    const memo = f.sim.seedCreditMemo({ customerId: customer.Id, amountCents: 3000 });
    const documents = { CustomerRef: { value: customer.Id }, CurrencyRef: { value: 'USD' } };
    const application = await f.sim.client.create('Payment', {
      ...documents, TotalAmt: 0, PrivateNote: 'Credit application from Alga',
      Line: [
        { Amount: 30, LinkedTxn: [{ TxnId: invoice.Id, TxnType: 'Invoice' }] },
        { Amount: 30, LinkedTxn: [{ TxnId: memo.Id, TxnType: 'CreditMemo' }] },
      ],
    });
    const cash = await f.sim.client.create('Payment', {
      ...documents, TotalAmt: 20, Line: [{ Amount: 20, LinkedTxn: [{ TxnId: invoice.Id, TxnType: 'Invoice' }] }],
    });
    const refund = await f.sim.client.create('RefundReceipt', {
      ...documents, DepositToAccountRef: { value: f.account.Id },
      Line: [{ DetailType: 'SalesItemLineDetail', Amount: 5, SalesItemLineDetail: { ItemRef: { value: 'item-1' } } }],
    });
    const { changes } = await f.sim.client.fetchChanges(since);
    const pick = (...ids: [string, string][]) => changes.filter(change =>
      ids.some(([type, id]) => change.entityType === type && change.externalId === id));

    const polled = vi.spyOn(f.sim.client, 'fetchChanges');
    const reads = vi.spyOn(f.sim.client, 'read').mockRejectedValue(new Error('429 Too Many Requests'));
    const poll = async (set: typeof changes, tenant = f.tenant, realm = f.scope.targetRealm) => {
      polled.mockResolvedValueOnce({ changes: set, truncated: false, fetchedAt: since });
      return (await f.adapter.fetchChanges(tenant, since, realm)).changes;
    };

    // The memo is absent from the change set. This tenant's AlgaPay records are
    // all mapped; another tenant and another realm have none at all.
    const absentMemo = pick(['Payment', application.Id]);
    for (const [tenant, realm] of [[f.tenant, f.scope.targetRealm], [randomUUID(), f.scope.targetRealm], [f.tenant, 'company-b']]) {
      const result = await poll(absentMemo, tenant, realm);
      expect(result).toStrictEqual(absentMemo.map(change => normalizeQboChange(change)));
      expect((result[0].normalized as { allocations: unknown[] }).allocations)
        .toEqual([{ externalInvoiceId: invoice.Id, amountCents: 3000 }]);
    }

    const ordinary = pick(['Payment', cash.Id], ['CreditMemo', memo.Id], ['RefundReceipt', refund.Id]);
    expect(ordinary).toHaveLength(3);
    const passed = await poll(ordinary);
    expect(passed).toStrictEqual(ordinary.map(change => normalizeQboChange(change)));
    expect(passed.filter(change => 'adjustmentReference' in change)).toEqual([]);
    expect(reads).not.toHaveBeenCalled();
  }, 60_000);

  it('S23 withholds a self-applied AlgaPay credit whose memo is not in the change set', async () => {
    const f = await qboAdjustmentFixture();
    await f.run();
    const [memo] = f.sim.entities('CreditMemo');
    const since = new Date(Date.now() - 60_000).toISOString();
    f.sim.options.autoApplyCredits = true;
    await f.drawNext(false);
    f.sim.options.autoApplyCredits = false;
    const selfApplied = (await f.sim.client.fetchChanges(since)).changes.filter(change =>
      change.entityType === 'Payment' && Number(change.payload.TotalAmt) === 0);
    expect(selfApplied).toHaveLength(1);

    const polled = vi.spyOn(f.sim.client, 'fetchChanges');
    const reads = vi.spyOn(f.sim.client, 'read');
    const poll = async () => {
      polled.mockResolvedValueOnce({ changes: selfApplied, truncated: false, fetchedAt: since });
      return (await f.adapter.fetchChanges(f.tenant, since, f.scope.targetRealm)).changes;
    };
    expect((await poll())[0].normalized).toMatchObject({ allocations: [] });
    expect(reads).not.toHaveBeenCalled();

    // The memo exists in QuickBooks but its mapping is not saved yet.
    expect(await db('tenant_external_entity_mappings').where({
      tenant: f.tenant, alga_entity_type: 'algapay_adjustment_effect', external_entity_id: memo.Id,
    }).del()).toBe(1);
    expect((await poll())[0].normalized).toMatchObject({ allocations: [] });
    expect(reads.mock.calls).toEqual([['CreditMemo', memo.Id]]);
    reads.mockRejectedValueOnce(new Error('429 Too Many Requests'));
    await expect(poll()).rejects.toThrow('429');
  }, 60_000);

  it('S23 applies a credit once when two workers write the same application together', async () => {
    const f = await qboAdjustmentFixture();
    await f.run();
    const [memo] = f.sim.entities('CreditMemo');
    const next = await f.drawNext();
    const write = f.provider.write.bind(f.provider);
    let replay: (() => Promise<void>) | undefined;
    vi.spyOn(f.provider, 'write').mockImplementation(async (request, evidence) => {
      if (request.step !== 'credit_application') return write(request, evidence);
      replay = () => write(request, evidence);
      await Promise.all([replay(), replay()]);
    });
    await f.run();

    // Both workers passed the precondition and sent the write.
    expect(f.written('Payment')).toHaveLength(2);
    const applications = () => f.sim.entities('Payment').filter(row => row.TotalAmt === 0);
    const balances = () => [f.balance('CreditMemo', memo.Id), f.balance('Invoice', next.remoteId)];
    expect(applications()).toHaveLength(1);
    expect(balances()).toEqual([0, 450]);
    await expect(replay!()).rejects.toMatchObject({ code: 'QBO_CREDIT_APPLICATION_PRECONDITION' });
    expect(f.written('Payment')).toHaveLength(2);
    expect(applications()).toHaveLength(1);
    expect(balances()).toEqual([0, 450]);
    expect(await f.state(f.credit)).toMatchObject({ state: 'synced' });
  }, 60_000);

  type QboFixture = Awaited<ReturnType<typeof qboAdjustmentFixture>>;

  /** What a QuickBooks payment applies to each record, in dollars. */
  const appliedTo = (payment: Record<string, any>) => Object.fromEntries(
    (payment.Line as any[]).map(line => [`${line.LinkedTxn[0].TxnType}:${line.LinkedTxn[0].TxnId}`, Number(line.Amount)]));
  const writeIntentsOf = (tenant: string) =>
    db('algapay_accounting_evidence').where({ tenant, kind: 'write_started' });
  const pendingTasks = (tenant: string) => db('workflow_tasks').where({ tenant, status: 'pending' });

  function expectOneCorrection(f: QboFixture, dollars: number) {
    const [entry, ...others] = f.sim.entities('JournalEntry');
    expect(others).toEqual([]);
    expect(appliedTo(f.settlement)).toMatchObject({ [`JournalEntry:${entry.Id}`]: dollars });
    expect(f.settlement.TotalAmt).toBe(500);
    expect(f.balance('Invoice', f.sale.Id)).toBe(dollars);
    return entry;
  }

  /** Another confirmed refund against the fixture's original payment. */
  async function confirmAnotherRefund(f: QboFixture, amountMinor: number, mode: 'repayment' | 'refund' = 'repayment') {
    const next = await f.seedAdjustment(amountMinor, 0, mode);
    const refund = await f.providerRefund({ refundAmount: amountMinor, idempotencyKey: next.leg.leg_id });
    await db('algapay_command_outbox').where({ tenant: f.tenant, command_id: next.command.command_id }).update({
      status: 'succeeded', payload: { ...next.payload, remote_refund_id: refund.refund_id,
        remote_transaction_id: refund.transaction_id, remote_allocation_id: refund.allocation_id,
        remote_external_reference: refund.external_reference, remote_request_id: refund.request_id },
    });
    await f.engine.pollEvents(f.tenant, f.connectionId);
    const operations = await adjustmentAccounting(f.tenant) as AccountingSyncOperation[];
    return operations.find(op => op.payload!.legId === next.leg.leg_id)!;
  }

  it.each([
    ['part of', 7500, 75], ['all of', 50000, 500],
  ])('S24 reopens %s the original invoice with one linked correction and no sale, income or tax change',
    async (_label, repaidMinor, dollars) => {
      const f = await qboAdjustmentFixture({ mode: 'repayment', repaidMinor });
      const saleBefore = structuredClone({ ...f.sale, Balance: 0, SyncToken: '' });
      await f.run();
      expect(await f.state(f.cash)).toMatchObject({ state: 'synced', evidence: { differences: [], observed: { economics: {
        sourceInvoiceMinor: 50000, sourcePaymentMinor: 50000, effectMinor: repaidMinor,
        cashMovementMinor: -repaidMinor, taxReductionMinor: 0, revenueReductionMinor: 0, remainingCreditMinor: 0,
        openReceivablesMinor: { [f.sale.Id]: repaidMinor },
      } } } });
      const entry = expectOneCorrection(f, dollars);
      expect(appliedTo(f.settlement)).toEqual({
        [`JournalEntry:${entry.Id}`]: dollars, ...(dollars < 500 ? { [`Invoice:${f.sale.Id}`]: 500 - dollars } : {}),
      });
      expect(entry).toMatchObject({ Line: [
        { Amount: dollars, JournalEntryLineDetail: { PostingType: 'Debit', AccountRef: { value: f.receivable.Id },
          Entity: { Type: 'Customer', EntityRef: { value: f.customer.Id } } } },
        { Amount: dollars, JournalEntryLineDetail: { PostingType: 'Credit', AccountRef: { value: f.account.Id } } },
      ] });
      expect({ ...f.sale, Balance: 0, SyncToken: '' }).toEqual(saleBefore);
      expect([f.sim.entities('CreditMemo'), f.sim.entities('RefundReceipt')]).toEqual([[], []]);

      // Two full cycles import the echo of the relink without touching the books.
      await updateAccountingSyncSettings(db, f.tenant, { autoSyncEnabled: true });
      const before = await f.localBooks();
      for (let poll = 0; poll < 2; poll++) {
        expect(await f.cycle()).toMatchObject({
          status: 'succeeded', stats: { paymentsApplied: 0, paymentsReversed: 0, exceptionsCreated: 0 },
        });
      }
      expect(await f.localBooks()).toEqual(before);
      expect(await pendingTasks(f.tenant)).toEqual([]);
      expect(await f.state(f.cash)).toMatchObject({ state: 'synced' });
      expectOneCorrection(f, dollars);
      expect(f.written('JournalEntry')).toHaveLength(1);
    }, 60_000);

  it.each([
    ['moves more of the invoice amount off it', (f: QboFixture) => [
      { Amount: 400, LinkedTxn: [{ TxnId: f.sale.Id, TxnType: 'Invoice' }] }, f.settlement.Line[1],
    ]],
    ['removes the correction link', (f: QboFixture) => [f.settlement.Line[0]]],
  ])('S24 still flags a person who %s after our relink', async (_label, edit) => {
    const f = await qboAdjustmentFixture({ mode: 'repayment' });
    await f.run();
    await updateAccountingSyncSettings(db, f.tenant, { autoSyncEnabled: true });
    expect(await f.cycle()).toMatchObject({ status: 'succeeded', stats: { paymentsReversed: 0 } });
    const before = await f.localBooks();
    await f.sim.client.update('Payment', { Id: f.settlement.Id, SyncToken: f.settlement.SyncToken, Line: edit(f) });

    expect(await f.cycle()).toMatchObject({ status: 'succeeded', stats: { paymentsApplied: 0, paymentsReversed: 0 } });
    expect(await f.localBooks()).toEqual(before);
    const reasons = (await pendingTasks(f.tenant)).map(task => task.context_data.reason);
    expect(reasons).toContain('linked_adjustment_payment');
    expect(await f.state(f.cash)).toMatchObject({ state: 'review' });
    expect(f.written('JournalEntry')).toHaveLength(1);
  }, 60_000);

  it('S24 keeps another invoice on the same payment untouched', async () => {
    const f = await qboAdjustmentFixture({ mode: 'repayment' });
    const other = await f.sim.client.create('Invoice', {
      CustomerRef: { value: f.customer.Id }, CurrencyRef: { value: 'USD' },
      Line: [{ DetailType: 'SalesItemLineDetail', Amount: 100, SalesItemLineDetail: { ItemRef: { value: 'item-1' } } }],
    });
    await f.sim.client.update('Payment', {
      Id: f.settlement.Id, SyncToken: f.settlement.SyncToken, TotalAmt: 600,
      Line: [...f.settlement.Line, { Amount: 100, LinkedTxn: [{ TxnId: other.Id, TxnType: 'Invoice' }] }],
    });
    await f.run();
    expect(await f.state(f.cash)).toMatchObject({ state: 'synced' });
    const [entry] = f.sim.entities('JournalEntry');
    expect(appliedTo(f.settlement)).toEqual({
      [`Invoice:${f.sale.Id}`]: 425, [`Invoice:${other.Id}`]: 100, [`JournalEntry:${entry.Id}`]: 75,
    });
    expect([f.settlement.TotalAmt, f.balance('Invoice', other.Id)]).toEqual([600, 0]);
  }, 30_000);

  it('S24 reconciles two repayments queued on one payment, then an ordinary refund of it', async () => {
    const f = await qboAdjustmentFixture({ mode: 'repayment' });
    const second = await confirmAnotherRefund(f, 5000);
    await f.run();
    await f.run();
    for (const op of [f.cash, second]) {
      expect(await f.state(op)).toMatchObject({ state: 'synced', evidence: { differences: [], observed: { economics: {
        sourcePaymentMinor: 50000, openReceivablesMinor: { [f.sale.Id]: 12500 },
      } } } });
    }
    expect(Object.values(appliedTo(f.settlement)).sort((a, b) => a - b)).toEqual([50, 75, 375]);
    expect([f.settlement.TotalAmt, f.balance('Invoice', f.sale.Id)]).toEqual([500, 125]);
    expect(await pendingTasks(f.tenant)).toEqual([]);

    const ordinary = await confirmAnotherRefund(f, 5000, 'refund');
    await f.run();
    expect(await f.state(ordinary)).toMatchObject({ state: 'synced', evidence: { differences: [], observed: { economics: {
      sourcePaymentMinor: 50000, effectMinor: 5000, openReceivablesMinor: { [f.sale.Id]: 12500 },
    } } } });
    await f.run();
    for (const op of [f.cash, second, ordinary]) expect(await f.state(op)).toMatchObject({ state: 'synced' });
    expect(f.written('JournalEntry')).toHaveLength(2);
    expect(f.written('RefundReceipt')).toHaveLength(1);
  }, 90_000);

  it.each([
    ['the entry is accepted but its response is lost', 'createEntity', true],
    ['the worker dies between the entry and the relink', 'updateEntity', false],
    ['the relink is accepted but its response is lost', 'updateEntity', true],
  ] as const)('S24 converges on one correction when %s', async (_label, method, accepted) => {
    const f = await qboAdjustmentFixture({ mode: 'repayment' });
    const sim = f.sim as unknown as Record<string, (...args: unknown[]) => unknown>;
    const real = sim[method].bind(f.sim);
    let lost = false;
    vi.spyOn(sim, method).mockImplementation((...args: unknown[]) => {
      if (lost || !['JournalEntry', 'Payment'].includes(args[0] as string)) return real(...args);
      lost = true;
      if (accepted) real(...args);
      // The read-back fails too, so recovery happens on a later cycle.
      vi.spyOn(f.sim.client, 'read').mockRejectedValueOnce(new Error('timeout'));
      throw new Error('timeout');
    });
    await f.run();
    expect(await f.state(f.cash)).toMatchObject({ state: 'review', reason: 'accounting_lookup_unavailable' });
    expect(f.sim.entities('JournalEntry')).toHaveLength(method === 'createEntity' || lost ? 1 : 0);
    await updateAccountingSyncSettings(db, f.tenant, { autoSyncEnabled: true });
    const before = await f.localBooks();
    expect(await f.cycle()).toMatchObject({ status: 'succeeded', stats: { paymentsReversed: 0, exceptionsCreated: 0 } });
    await f.run();
    expect(await f.state(f.cash)).toMatchObject({ state: 'synced', evidence: { differences: [] } });
    expectOneCorrection(f, 75);
    expect(f.written('JournalEntry')).toHaveLength(1);
    expect(await f.localBooks()).toEqual(before);
  }, 60_000);

  /** A repayment whose entry QuickBooks accepted and whose relink it then refused. */
  async function strandedRepayment() {
    const f = await qboAdjustmentFixture({ mode: 'repayment' });
    const updates = vi.spyOn(f.sim.client, 'update').mockRejectedValue(new Error('Business Validation Error'));
    await f.run();
    expect(await f.state(f.cash)).toMatchObject({ state: 'review', reason: 'accounting_lookup_absent' });
    const [entry, ...others] = f.sim.entities('JournalEntry');
    expect(others).toEqual([]);
    expect(f.balance('Invoice', f.sale.Id)).toBe(0);
    return { f, entry, updates };
  }

  /** A person applies the original payment to a correcting entry in QuickBooks. */
  const applyPayment = (f: QboFixture, entryId: string) => f.sim.client.update('Payment', {
    Id: f.settlement.Id, SyncToken: f.settlement.SyncToken, Line: [
      { Amount: 425, LinkedTxn: [{ TxnId: f.sale.Id, TxnType: 'Invoice' }] },
      { Amount: 75, LinkedTxn: [{ TxnId: entryId, TxnType: 'JournalEntry' }] },
    ],
  });

  it('S24 finishes a rejected relink with the same entry once QuickBooks accepts it', async () => {
    const { f, entry, updates } = await strandedRepayment();
    updates.mockRestore();
    await f.run();
    expect(await f.state(f.cash)).toMatchObject({ state: 'synced', evidence: { differences: [] } });
    expect(expectOneCorrection(f, 75).Id).toBe(entry.Id);
    expect(f.written('JournalEntry')).toHaveLength(1);
  }, 30_000);

  it('S24 reaches synced when finance applies the payment to a stranded entry', async () => {
    const { f, entry, updates } = await strandedRepayment();
    updates.mockRestore();
    await applyPayment(f, entry.Id);
    await f.run();
    expect(await f.state(f.cash)).toMatchObject({ state: 'synced', evidence: { differences: [] } });
    expect(expectOneCorrection(f, 75).Id).toBe(entry.Id);
    expect(f.written('JournalEntry')).toHaveLength(1);
    expect(await pendingTasks(f.tenant)).toEqual([]);
  }, 30_000);

  it('S24 leaves a deleted stranded entry for finance to replace by hand', async () => {
    const { f, entry, updates } = await strandedRepayment();
    await f.sim.client.deleteJournalEntry(entry.Id, entry.SyncToken);
    updates.mockClear();
    updates.mockRestore();
    const relinks = vi.spyOn(f.sim.client, 'update');
    const payment = structuredClone(f.settlement);
    const live = () => f.sim.entities('JournalEntry').filter(row => !row.deleted);
    for (let cycle = 0; cycle < 3; cycle++) {
      await f.run();
      expect(await f.state(f.cash)).toMatchObject({ state: 'review', reason: 'accounting_lookup_absent' });
    }
    expect(relinks).not.toHaveBeenCalled();
    expect(live()).toEqual([]);
    expect(f.settlement).toEqual(payment);
    expect(f.balance('Invoice', f.sale.Id)).toBe(0);
    // Any repeated create carries the original requestid, so QuickBooks replays it.
    expect(new Set(f.written('JournalEntry').map(call => call[2])).size).toBe(1);

    const { Id: _id, SyncToken: _token, DocNumber: _number, deleted: _deleted, ...byHand } = structuredClone(entry);
    const replacement = await f.sim.client.create('JournalEntry', byHand);
    await applyPayment(f, replacement.Id);
    expect(await closeAdjustmentReconciliation({
      scope: f.scope, operation: f.cash, provider: f.provider, reader: readAdjustmentAccountingConnections,
      revision: (await f.state(f.cash) as { revision: string }).revision,
      reason: 'Entered by finance', reference: replacement.Id, operator: f.user.user_id,
      authorize: async () => true, admission: async () => true,
    })).toBe(true);
    await f.run();
    expect(await f.state(f.cash)).toMatchObject({ state: 'manually_reconciled', evidence: { differences: [] } });
    expect(live()).toEqual([replacement]);
    expect(f.balance('Invoice', f.sale.Id)).toBe(75);
    expect(await pendingTasks(f.tenant)).toEqual([]);
  }, 60_000);

  it('S24 does not relink while a created entry cannot be read back', async () => {
    const f = await qboAdjustmentFixture({ mode: 'repayment' });
    const updates = vi.spyOn(f.sim.client, 'update');
    const read = f.sim.client.read.bind(f.sim.client);
    let failed = false;
    vi.spyOn(f.sim.client, 'read').mockImplementation(async (type, id) => {
      if (type === 'JournalEntry' && !failed) {
        failed = true;
        throw new Error('timeout');
      }
      return read(type, id);
    });
    await f.run();
    expect(await f.state(f.cash)).toMatchObject({ state: 'review', reason: 'accounting_lookup_absent' });
    expect(updates).not.toHaveBeenCalled();
    await f.run();
    expect(await f.state(f.cash)).toMatchObject({ state: 'synced' });
    expectOneCorrection(f, 75);
    expect(f.written('JournalEntry')).toHaveLength(1);
  }, 30_000);

  it('S24 produces one correction from overlapping cycles and overlapping writes', async () => {
    const f = await qboAdjustmentFixture({ mode: 'repayment' });
    const write = f.provider.write.bind(f.provider);
    vi.spyOn(f.provider, 'write').mockImplementation(async request => {
      // The loser of the payment's SyncToken fails; the winner's relink stands.
      await Promise.allSettled([write(request), write(request)]);
    });
    await Promise.all([f.run(), f.run()]);
    await f.run();
    expect(await f.state(f.cash)).toMatchObject({ state: 'synced' });
    expectOneCorrection(f, 75);

    // A worker that lost its lease can still deliver the same request.
    const [{ evidence }] = await writeIntentsOf(f.tenant);
    const request = {
      binding: evidence.binding, step: evidence.step, reference: evidence.reference, effectId: evidence.effectId,
      prerequisiteIds: evidence.prerequisiteIds, source: f.cash.payload!,
    };
    const token = f.settlement.SyncToken;
    // It finds the linked entry and moves nothing, although 425 would still cover the amount.
    await write(request);
    expect(f.settlement.SyncToken).toBe(token);
    expectOneCorrection(f, 75);
  }, 60_000);

  it('S24 refuses before writing for each unsupported condition, then delivers once it is fixed', async () => {
    const f = await qboAdjustmentFixture({ mode: 'repayment', clearing: 'none' });
    const updates = vi.spyOn(f.sim.client, 'update');
    const refusedWith = async (reason: string) => {
      await f.run();
      expect(await f.state(f.cash), reason).toMatchObject({ state: 'blocked', reason });
      expect([f.creates.mock.calls, updates.mock.calls, await writeIntentsOf(f.tenant)]).toEqual([[], [], []]);
    };
    /** Change one QuickBooks record, expect the refusal, and put it back. */
    const refusedWhile = async (record: Record<string, any>, change: Record<string, unknown>, reason: string) => {
      const original = structuredClone(record);
      Object.assign(record, change);
      await refusedWith(reason);
      for (const key of Object.keys(change)) {
        if (key in original) record[key] = original[key];
        else delete record[key];
      }
    };

    await refusedWith('missing_clearing_account');
    const income = f.sim.seedAccount({ name: 'Sales', accountType: 'Income' });
    await updateAccountingSyncSettings(db, f.tenant, { depositAccountRef: { value: income.Id, name: income.Name } });
    await refusedWith('invalid_clearing_account');
    await f.setClearingSetting();

    await refusedWhile(f.receivable, { Active: false }, 'missing_receivable_account');
    const second = f.sim.seedAccount({ name: 'A/R 2', accountType: 'Accounts Receivable' });
    await refusedWith('ambiguous_receivable_account');
    second.Active = false;

    const stranger = { CustomerRef: { value: f.sim.seedCustomer({ name: 'Someone else' }).Id } };
    const voided = { TotalAmt: 0, PrivateNote: 'Voided' };
    await refusedWhile(f.settlement, { ...voided, Line: [] }, 'original_payment_voided');
    await refusedWhile(f.sale, voided, 'original_invoice_voided');
    await refusedWhile(f.settlement, stranger, 'original_payment_customer_mismatch');
    await refusedWhile(f.sale, stranger, 'original_invoice_customer_mismatch');
    await refusedWhile(f.settlement, { Line: [{ ...f.settlement.Line[0], Amount: 50 }] },
      'original_payment_insufficient_application');
    await refusedWhile(f.settlement, { Line: [{ Amount: 500, LinkedTxn: [
      ...f.settlement.Line[0].LinkedTxn, { TxnId: 'other', TxnType: 'Expense' },
    ] }] }, 'unsupported_payment_allocation');
    await refusedWhile(f.settlement, { CurrencyRef: { value: 'EUR' } }, 'currency_mismatch');
    await refusedWhile(f.sale, { CurrencyRef: { value: 'EUR' } }, 'currency_mismatch');
    f.sim.options.homeCurrency = 'EUR';
    await refusedWith('unsupported_multicurrency');
    f.sim.options.homeCurrency = undefined;

    // The refund date is closed, then only the original payment's date is.
    f.sim.options.bookCloseDate = '2999-12-31';
    await refusedWith('closed_accounting_period');
    f.sim.options.bookCloseDate = '2020-06-30';
    await refusedWhile(f.settlement, { TxnDate: '2020-06-30' }, 'closed_accounting_period');
    f.sim.options.bookCloseDate = undefined;

    const preferences = vi.spyOn(f.sim.client, 'getPreferences').mockRejectedValueOnce(new Error('timeout'));
    await refusedWith('accounting_prerequisite_unavailable');
    preferences.mockResolvedValueOnce({ CurrencyPrefs: { HomeCurrency: { value: 'USD' } } });
    await refusedWith('accounting_prerequisite_unavailable');

    for (const [type, reason] of [
      ['invoice', 'original_invoice_not_found'], ['invoice_payment', 'original_payment_not_found'],
    ]) {
      const mapping = db('tenant_external_entity_mappings').where({ tenant: f.tenant, alga_entity_type: type });
      const [{ external_entity_id: remoteId }] = await mapping.clone();
      await mapping.clone().update({ external_entity_id: 'missing' });
      await refusedWith(reason);
      await mapping.clone().update({ external_entity_id: remoteId });
    }

    await f.run();
    expect(await f.state(f.cash)).toMatchObject({ state: 'synced' });
    expectOneCorrection(f, 75);
  }, 90_000);

  it('S24 closes a closed-period repayment only with a verifiable manual correction, and reopens on drift', async () => {
    const f = await qboAdjustmentFixture({ mode: 'repayment' });
    f.sim.options.bookCloseDate = '2999-12-31';
    await f.run();
    const blocked = await f.state(f.cash) as { revision: string };
    expect(blocked).toMatchObject({ state: 'blocked', reason: 'closed_accounting_period' });
    expect((await pendingTasks(f.tenant)).map(task => task.context_data.entity_id ?? task.context_data.op_id))
      .toHaveLength(1);

    const close = async (reference: string, authorized = true) => closeAdjustmentReconciliation({
      scope: f.scope, operation: f.cash, provider: f.provider, reader: readAdjustmentAccountingConnections,
      revision: (await f.state(f.cash) as { revision: string }).revision,
      reason: 'Entered by finance', reference, operator: f.user.user_id,
      authorize: async () => authorized, admission: async () => true,
    });
    const effectId = f.cash.payload!.effectId as string;
    /** Finance enters the entry and applies the payment to it, with the books briefly reopened. */
    async function enterByHand(dollars: number, memo: string, options: { apply?: boolean; credit?: string } = {}) {
      f.sim.options.bookCloseDate = undefined;
      const side = (PostingType: string, value: string, detail = {}) => ({
        Amount: dollars, DetailType: 'JournalEntryLineDetail',
        JournalEntryLineDetail: { PostingType, AccountRef: { value }, ...detail },
      });
      const entry = await f.sim.client.create('JournalEntry', {
        CurrencyRef: { value: 'USD' }, PrivateNote: memo,
        Line: [
          side('Debit', f.receivable.Id, { Entity: { Type: 'Customer', EntityRef: { value: f.customer.Id } } }),
          side('Credit', options.credit ?? f.account.Id),
        ],
      });
      if (options.apply !== false) {
        await f.sim.client.update('Payment', { Id: f.settlement.Id, SyncToken: f.settlement.SyncToken, Line: [
          { Amount: 500 - dollars, LinkedTxn: [{ TxnId: f.sale.Id, TxnType: 'Invoice' }] },
          { Amount: dollars, LinkedTxn: [{ TxnId: entry.Id, TxnType: 'JournalEntry' }] },
        ] });
      }
      f.sim.options.bookCloseDate = '2999-12-31';
      return entry;
    }
    async function remove(entry: { Id: string; SyncToken: string }) {
      f.sim.options.bookCloseDate = undefined;
      await f.sim.client.deleteJournalEntry(entry.Id, entry.SyncToken);
      // The person also puts the payment back on the invoice.
      await f.sim.client.update('Payment', { Id: f.settlement.Id, SyncToken: f.settlement.SyncToken, Line: [
        { Amount: 500, LinkedTxn: [{ TxnId: f.sale.Id, TxnType: 'Invoice' }] },
      ] });
      f.sim.options.bookCloseDate = '2999-12-31';
    }
    const marker = `[alga-ref:${effectId}]`;
    const income = f.sim.seedAccount({ name: 'Sales', accountType: 'Income' });

    expect(await close('missing')).toBe(false);
    for (const [dollars, memo, options] of [
      [75, marker, { apply: false }],
      [50, marker, {}],
      [75, 'Unrelated adjustment', {}],
      [75, marker, { credit: income.Id }],
    ] as const) {
      const entry = await enterByHand(dollars, memo, options);
      expect(await close(entry.Id), `${dollars} ${memo}`).toBe(false);
      await remove(entry);
    }

    const entry = await enterByHand(75, marker);
    expect(await close(entry.Id, false)).toBe(false);
    expect(await close(entry.Id)).toBe(true);
    await f.run();
    expect(await f.state(f.cash)).toMatchObject({ state: 'manually_reconciled', evidence: { differences: [] } });
    expect(await pendingTasks(f.tenant)).toEqual([]);

    await remove(entry);
    await f.run();
    expect(await f.state(f.cash)).toMatchObject({ state: 'review' });
    expect(await pendingTasks(f.tenant)).toHaveLength(1);
    expect(f.written('JournalEntry')).toHaveLength(5);
  }, 90_000);

  it('S23 blocks a missing clearing account, item or tax mapping without a write, then delivers once it exists', async () => {
    const f = await qboAdjustmentFixture({ clearing: 'none', mapItem: false, mapTax: false });
    const blockedWith = async (reason: string, op: AccountingSyncOperation) => {
      await f.run();
      expect(await f.state(op)).toMatchObject({ state: 'blocked', reason });
    };
    await blockedWith('missing_item_mapping', f.cash);
    await f.mapItemCode();
    await blockedWith('missing_tax_code_mapping', f.cash);
    expect(f.creates).not.toHaveBeenCalled();
    await f.mapTaxCode();
    await blockedWith('missing_clearing_account', f.cash);
    expect(await f.state(f.credit)).toMatchObject({ state: 'synced' });
    expect(f.written('RefundReceipt')).toHaveLength(0);
    const income = f.sim.seedAccount({ name: 'Sales', accountType: 'Income' });
    await updateAccountingSyncSettings(db, f.tenant, { depositAccountRef: { value: income.Id, name: income.Name } });
    await blockedWith('invalid_clearing_account', f.cash);
    expect(await db('algapay_accounting_evidence').where({
      tenant: f.tenant, op_id: f.cash.op_id, kind: 'write_started',
    })).toEqual([]);
    await f.setClearingSetting();
    await f.run();
    expect(await f.state(f.cash)).toMatchObject({ state: 'synced' });
    expect(f.written('RefundReceipt')).toHaveLength(1);
  }, 60_000);

  /** The user-facing void: the local void under the invoice lock, then the queued provider void. */
  async function voidThroughAlga(f: Awaited<ReturnType<typeof qboAdjustmentFixture>>, invoiceId: string) {
    vi.stubEnv('EDITION', 'ee');
    connectedQboByTenant.set(f.tenant, f.scope.targetRealm);
    await db.transaction(async trx => {
      const invoice = await trx('invoices').where({ tenant: f.tenant, invoice_id: invoiceId }).forUpdate().first();
      expect(await voidInvoiceLocally(trx, f.tenant, {
        invoice, lockedInvoice: invoice, reason: 'fixture void', actorUserId: f.user.user_id, now: new Date().toISOString(),
      })).toEqual({ ok: true });
    });
    await enqueueInvoiceVoid(db, f.tenant, invoiceId, { actorUserId: f.user.user_id, allowRemoteMutate: true });
  }

  /** A $50 draw on a local invoice, delivered to QuickBooks by full sync cycles. */
  async function syncedDraw() {
    vi.stubEnv('EDITION', 'ee');
    const f = await qboAdjustmentFixture();
    await f.cycle();
    const next = await f.drawNext();
    await f.cycle();
    const [memo] = f.sim.entities('CreditMemo');
    const application = f.sim.entities('Payment').find(row => row.TotalAmt === 0)!;
    expect(f.balance('CreditMemo', memo.Id)).toBe(0);
    expect(f.balance('Invoice', next.remoteId)).toBe(450);
    f.voids.mockClear();
    const invoiceVoids = vi.spyOn(f.sim.client, 'voidInvoice');
    const voidOp = () => db('accounting_sync_operations')
      .where({ tenant: f.tenant, operation: 'void_invoice', alga_entity_id: next.invoiceId }).first();
    const remote = (type: string, id: string) => f.sim.entities(type).find(row => row.Id === id)!;
    async function expectReturned() {
      expect(f.voids).toHaveBeenCalledTimes(1);
      expect(remote('Payment', application.Id)).toMatchObject({ TotalAmt: 0, Line: [] });
      expect(f.balance('CreditMemo', memo.Id)).toBe(50);
      expect(remote('Invoice', next.remoteId)).toMatchObject({ TotalAmt: 0, Balance: 0, PrivateNote: 'Voided' });
      expect(await f.state(f.credit)).toMatchObject({ state: 'synced', evidence: { differences: [], observed: { economics: {
        remainingCreditMinor: 5000, openReceivablesMinor: { [next.remoteId]: 0 },
      } } } });
      expect(await voidOp()).toMatchObject({ status: 'done', last_error: null });
    }
    async function expectStable() {
      const books = await f.localBooks();
      const writes = [f.creates.mock.calls.length, f.voids.mock.calls.length, invoiceVoids.mock.calls.length];
      expect(await f.cycle()).toMatchObject({ status: 'succeeded' });
      expect([f.creates.mock.calls.length, f.voids.mock.calls.length, invoiceVoids.mock.calls.length]).toEqual(writes);
      expect(await f.localBooks()).toEqual(books);
      await expectReturned();
    }
    return { ...f, next, memo, application, invoiceVoids, voidOp, remote, expectReturned, expectStable };
  }

  it('S23 returns drawn credit in QuickBooks before voiding the invoice that drew it', async () => {
    const f = await syncedDraw();
    const filed = vi.spyOn(WorkflowTaskSyncExceptionService.prototype, 'createOrUpdate');
    await voidThroughAlga(f, f.next.invoiceId);

    await f.cycle();
    // QuickBooks still shows the invoice open, so that is what is verified.
    expect(f.invoiceVoids).not.toHaveBeenCalled();
    expect(await f.voidOp()).toMatchObject({
      status: 'pending', attempts: 0, last_error: expect.stringContaining('AlgaPay credit'),
    });
    expect(await f.state(f.credit)).toMatchObject({ state: 'synced', evidence: { differences: [], observed: { economics: {
      remainingCreditMinor: 5000, openReceivablesMinor: { [f.next.remoteId]: 50000 },
    } } } });
    await f.cycle();

    await f.expectReturned();
    expect(f.voids.mock.invocationCallOrder[0]).toBeLessThan(f.invoiceVoids.mock.invocationCallOrder[0]);
    await f.expectStable();
    expect(filed.mock.calls.filter(([task]) => task.entityType.startsWith('algapay_'))).toEqual([]);
    filed.mockRestore();
  }, 120_000);

  it('S23 keeps the invoice unvoided while the credit cannot be returned, then completes both', async () => {
    const f = await syncedDraw();
    const blocked = vi.spyOn(f.sim.client, 'voidPayment').mockRejectedValue(new Error('QuickBooks unavailable'));
    await voidThroughAlga(f, f.next.invoiceId);
    await f.cycle();
    await f.cycle();

    expect(f.invoiceVoids).not.toHaveBeenCalled();
    expect(f.balance('Invoice', f.next.remoteId)).toBe(450);
    expect(await f.voidOp()).toMatchObject({
      status: 'pending', attempts: 0, last_error: expect.stringContaining('accounting_lookup_absent'),
    });
    expect(await f.state(f.credit)).toMatchObject({ state: 'review', reason: 'accounting_lookup_absent' });

    blocked.mockRestore();
    const voids = vi.spyOn(f.sim.client, 'voidPayment');
    await f.cycle();
    await f.cycle();
    expect(voids).toHaveBeenCalledTimes(1);
    expect(voids.mock.invocationCallOrder[0]).toBeLessThan(f.invoiceVoids.mock.invocationCallOrder[0]);
    expect(f.balance('CreditMemo', f.memo.Id)).toBe(50);
    expect(f.remote('Invoice', f.next.remoteId)).toMatchObject({ TotalAmt: 0, Balance: 0 });
    expect(await f.state(f.credit)).toMatchObject({ state: 'synced', evidence: { differences: [] } });
    expect(await f.voidOp()).toMatchObject({ status: 'done' });
  }, 120_000);

  it.each(['voided', 'external_voided'])(
    'S23 returns credit for an invoice already %s in QuickBooks with its application still linked',
    async syncStatus => {
      const f = await syncedDraw();
      await voidThroughAlga(f, f.next.invoiceId);
      // The state an earlier release, or a person in QuickBooks, leaves behind.
      const invoice = f.remote('Invoice', f.next.remoteId);
      await f.sim.client.voidInvoice(invoice.Id, invoice.SyncToken);
      await db('tenant_external_entity_mappings')
        .where({ tenant: f.tenant, alga_entity_type: 'invoice', alga_entity_id: f.next.invoiceId })
        .update({ sync_status: syncStatus });
      await db('accounting_sync_operations').where({ tenant: f.tenant, operation: 'void_invoice' })
        .update({ status: 'done' });
      f.invoiceVoids.mockClear();

      await f.cycle();
      await f.cycle();

      await f.expectReturned();
      expect(f.invoiceVoids).not.toHaveBeenCalled();
      await f.expectStable();
    }, 120_000);

  it.each([true, false])(
    'S23 voids an invoice whose draw never reached QuickBooks (invoice exported=%s)',
    async exported => {
      vi.stubEnv('EDITION', 'ee');
      const f = await qboAdjustmentFixture();
      await f.cycle();
      const next = await f.drawNext(exported);
      await voidThroughAlga(f, next.invoiceId);
      const invoiceVoids = vi.spyOn(f.sim.client, 'voidInvoice');

      await f.cycle();
      await f.cycle();

      expect(invoiceVoids).toHaveBeenCalledTimes(exported ? 1 : 0);
      expect(f.written('Payment')).toHaveLength(0);
      expect(f.voids).not.toHaveBeenCalled();
      expect(f.balance('CreditMemo', f.sim.entities('CreditMemo')[0].Id)).toBe(50);
      expect(await f.state(f.credit)).toMatchObject({ state: 'synced', evidence: { differences: [] } });
      expect(await db('accounting_sync_operations')
        .where({ tenant: f.tenant, operation: 'void_invoice', status: 'pending' })).toEqual([]);

      // The returned credit is spendable again and its next draw still delivers.
      await db('invoices').where({ tenant: f.tenant, invoice_id: next.invoiceId }).update({ invoice_number: 'INV-VOIDED' });
      const again = await f.drawNext();
      await f.cycle();
      await f.cycle();
      expect(f.written('Payment')).toHaveLength(1);
      expect(f.balance('Invoice', again.remoteId)).toBe(450);
      expect(await f.state(f.credit)).toMatchObject({ state: 'synced', evidence: { differences: [] } });
    }, 120_000);

  it('S23 refuses an AlgaPSA-only void until the delivered draw is restored in QuickBooks', async () => {
    const f = await syncedDraw();
    await expectAlgaOnlyVoidRefused(f, f.next.invoiceId);

    // Reversed in Alga, but QuickBooks still holds the application.
    await f.reverse(f.next.invoiceId);
    await expectAlgaOnlyVoidRefused(f, f.next.invoiceId);

    await f.cycle();
    expect(f.balance('CreditMemo', f.memo.Id)).toBe(50);
    expect(await voidAlgaOnly(f, f.next.invoiceId)).toEqual({ success: true });
    expect(await invoiceStatus(f.tenant, f.next.invoiceId)).toBe('cancelled');
    expect(f.invoiceVoids).not.toHaveBeenCalled();
  }, 120_000);

  it('S23 refuses an AlgaPSA-only void while a draw write was started and never resolved', async () => {
    const f = await qboAdjustmentFixture();
    await f.run();
    const next = await f.drawNext();
    const sim = f.sim as unknown as { createEntity(type: string, data: unknown): unknown };
    const real = sim.createEntity.bind(f.sim);
    vi.spyOn(sim, 'createEntity').mockImplementation((type, data) => {
      if (type === 'Payment') throw new Error('QuickBooks timed out');
      return real(type, data);
    });
    await f.run();
    const where = { tenant: f.tenant, op_id: f.credit.op_id };
    expect((await db('algapay_accounting_evidence').where({ ...where, kind: 'write_started' }))
      .filter(row => row.evidence.step === 'credit_application')).toHaveLength(1);
    expect(await db('algapay_accounting_steps').where({ ...where, step: 'credit_application' })).toEqual([]);
    expect(await db('tenant_external_entity_mappings')
      .where({ tenant: f.tenant, alga_entity_type: 'algapay_credit_application' })).toEqual([]);

    await expectAlgaOnlyVoidRefused(f, next.invoiceId);
  }, 120_000);

  it('S23 allows an AlgaPSA-only void for a draw that never reached QuickBooks, whatever another tenant holds', async () => {
    const f = await qboAdjustmentFixture();
    await f.run();
    const next = await f.drawNext();
    const draw = await db('algapay_adjustment_effects')
      .where({ tenant: f.tenant, effect_kind: 'credit_application' }).first('effect_id');
    const other = await createTenant(db, 'Unrelated tenant');
    await new SyncMappingLedger(db, other, 'quickbooks_online').insert({
      algaEntityType: 'algapay_credit_application', algaEntityId: draw.effect_id,
      externalEntityId: 'foreign-payment', targetRealm: 'company-a',
    });
    const plain = await createInvoice(f.tenant, { totalAmount: 10000 });

    expect(await voidAlgaOnly(f, next.invoiceId)).toEqual({ success: true });
    expect(await voidAlgaOnly(f, plain.invoiceId)).toEqual({ success: true });
    expect(await invoiceStatus(f.tenant, next.invoiceId)).toBe('cancelled');
    actionContext.db = null;

    // The returned credit is not applied in QuickBooks afterwards.
    await f.run();
    expect(f.written('Payment')).toHaveLength(0);
  }, 120_000);

  it('S23 keeps another tenant out of the delivered-draw check', async () => {
    const f = await syncedDraw();
    const other = await createTenant(db, 'Unrelated tenant');
    expect(await db.transaction(trx => hasAdjustmentCreditInAccounting(trx, f.tenant, f.next.invoiceId))).toBe(true);
    expect(await db.transaction(trx => hasAdjustmentCreditInAccounting(trx, other, f.next.invoiceId))).toBe(false);
  }, 120_000);

  it('S23 writes no draw when the invoice is voided while the worker is about to record intent', async () => {
    vi.stubEnv('EDITION', 'ee');
    const f = await qboAdjustmentFixture();
    await f.run();
    const next = await f.drawNext();

    // A void holds the invoice row, has already seen no draw, and has not committed.
    let delivery: Promise<unknown> | undefined;
    let finished = false;
    await db.transaction(async trx => {
      const invoice = await trx('invoices').where({ tenant: f.tenant, invoice_id: next.invoiceId }).forUpdate().first();
      expect(await hasAdjustmentCreditInAccounting(trx, f.tenant, next.invoiceId)).toBe(false);
      delivery = f.run().finally(() => { finished = true; });
      // The worker either waits on the held row or, unguarded, writes and finishes.
      await vi.waitFor(async () => {
        if (finished) return;
        const { rows } = await db.raw(`SELECT count(*)::int AS waiting FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`);
        expect(rows[0].waiting).toBeGreaterThan(0);
      }, { timeout: 30_000, interval: 100 });
      expect(await voidInvoiceLocally(trx, f.tenant, {
        invoice, lockedInvoice: invoice, reason: 'fixture void', actorUserId: f.user.user_id, now: new Date().toISOString(),
      })).toEqual({ ok: true });
    });
    await delivery;
    await f.run();

    expect(f.written('Payment')).toHaveLength(0);
    expect((await db('algapay_accounting_evidence').where({ tenant: f.tenant, kind: 'write_started' }))
      .filter(row => row.evidence.step === 'credit_application')).toEqual([]);
    expect(await f.state(f.credit)).toMatchObject({ state: 'synced', evidence: { differences: [] } });
  }, 120_000);

  it('T025 recovers a committed remote write after losing the worker and serializes repair before importing its echo', async () => {
    const f = await reconciliationFixture('split');
    const [cash, credit] = f.operations;
    const snapshot = async () => ({
      payments: await f.payments(), credits: await f.credits(), commands: await f.cashCommands(),
      allocations: await db('credit_allocations').where({ tenant: f.tenant }).orderBy('allocation_id'),
    });
    const before = await snapshot();
    const worker = await createTestDbConnection({ databaseName, recreate: false, runSeeds: false });
    const crash: AdjustmentAccountingProvider = {
      ...f.provider,
      write: async request => {
        await f.provider.write(request);
        await worker.destroy();
      },
    };
    await expect(f.run(worker, crash)).rejects.toThrow();
    expect(f.remote.size).toBe(1);
    const entry = [...f.remote.values()][0];
    expect(await db('algapay_accounting_steps').where({ tenant: f.tenant })).toEqual([]);
    expect(await f.rows()).toMatchObject([{ state: 'syncing', op_id: entry.binding.operationId }]);
    expect(await db('algapay_accounting_evidence').where({
      tenant: f.tenant, op_id: entry.binding.operationId, kind: 'write_started',
    })).toHaveLength(1);

    await f.rows().update({ lease_until: db.raw("clock_timestamp() - interval '1 second'") });
    f.setUnavailable(true);
    admission.enabled = false;
    const restarted = await createTestDbConnection({ databaseName, recreate: false, runSeeds: false });
    try {
      await Promise.all([f.run(restarted), f.run()]);
    } finally {
      await restarted.destroy();
    }
    expect(f.writes.filter(reference => reference === entry.reference)).toHaveLength(1);
    expect(f.lookups.filter(reference => reference === entry.reference)).toHaveLength(2);
    expect(await f.state(cash)).toMatchObject({ state: 'review', reason: 'provider_evidence_unavailable_or_conflicting' });
    expect(await f.state(credit)).toMatchObject({ state: 'review' });
    expect(await f.ledger.findByAlgaId('algapay_adjustment_effect', entry.effectId, f.scope.targetRealm))
      .toMatchObject({ external_entity_id: entry.remoteId, metadata: { adjustmentReference: entry.reference, syncToken: '1' } });

    const echo = { entityType: entry.entityType, externalId: entry.remoteId, deleted: false, syncToken: '1',
      adjustmentReference: entry.reference } satisfies AccountingExternalChange;
    const adapter = {
      type: f.scope.adapterType, capabilities: () => ({ supportsChangePolling: true }),
      fetchChanges: async () => ({ changes: [echo], fetchedAt: host.clock.now().toISOString(), truncated: false }),
      adjustmentAccounting: async () => f.provider,
    } as unknown as AccountingExportAdapter;
    f.setUnavailable(false);
    await updateAccountingSyncSettings(db, f.tenant, { autoSyncEnabled: true });
    expect(await runAccountingSyncCycle({ ...f.scope, adapter, force: true })).toMatchObject({
      status: 'succeeded', stats: { paymentsApplied: 0, paymentsReversed: 0 },
    });
    expect(f.remote.size).toBe(2);
    expect(f.writes).toHaveLength(2);
    expect(await snapshot()).toEqual(before);
    expect(await f.state(cash)).toMatchObject({ state: 'synced', evidence: { differences: [], expected: { economics: {
      cashMovementMinor: -10000, taxReductionMinor: 1001, revenueReductionMinor: 8999, remainingCreditMinor: 0,
      openReceivablesMinor: { 'original-invoice': 0 },
    } } } });
    expect(await f.state(credit)).toMatchObject({ state: 'synced', evidence: { differences: [], expected: { economics: {
      cashMovementMinor: 0, taxReductionMinor: 500, revenueReductionMinor: 4500, remainingCreditMinor: 5000,
    } } } });
    expect(Number(before.payments.reduce((total, row) => total + Number(row.amount), 0))).toBe(40000);
    expect(f.observedAmounts.get(cash.op_id)!.effectMinor + f.observedAmounts.get(credit.op_id)!.effectMinor).toBe(15000);

    const targetInvoiceId = await drawReconciliationCredit(f);
    expect(await f.state(credit)).toMatchObject({ state: 'review' });
    await f.run();
    expect(await f.state(credit)).toMatchObject({ state: 'queued', reason: 'awaiting_destination_invoice_mapping' });
    await f.map('invoice', targetInvoiceId, 'next-invoice');
    const creditEconomics = f.observedAmounts.get(credit.op_id)!;
    creditEconomics.openReceivablesMinor['next-invoice'] = 50000;
    await f.run();
    expect(await f.state(credit)).toMatchObject({ state: 'synced', evidence: { expected: { economics: {
      ...creditEconomics, remainingCreditMinor: 0, openReceivablesMinor: { 'original-invoice': 0, 'next-invoice': 45000 },
    } } } });
    creditEconomics.openReceivablesMinor['next-invoice'] = 45001;
    await f.run();
    expect(await f.state(credit)).toMatchObject({ state: 'review', reason: 'accounting_economics_mismatch',
      evidence: { differences: [{ field: 'openReceivablesMinor.next-invoice', deltaMinor: '1' }] } });
    captureReconciliationEvidence({
      scenario: 'worked split and post-draw mismatch', cashRetainedMinor: 40000, grossReductionMinor: 15000,
      taxReductionMinor: 1501, revenueReductionMinor: 13499,
      localRowsBeforeAndAfterSourceRepair: { payments: before.payments.length, credits: before.credits.length,
        refunds: before.commands.length, allocations: before.allocations.length },
      originalDueMinor: 0, issuedCreditMinor: 5000, nextDueMinor: 45000, creditAfterUseMinor: 0,
      sourceWritesAfterCrash: 1, sourceWritesAfterRepair: 2, actualDrawWrites: f.writes.length - 2,
      mismatch: { remoteNextDueMinor: 45001, state: (await f.state(credit))?.state },
    });
    creditEconomics.openReceivablesMinor['next-invoice'] = 45000;
    await db.transaction(trx => reverseCreditApplicationsForInvoice(trx, f.tenant, targetInvoiceId, f.user.user_id, 'fixture'));
    expect(await f.state(credit)).toMatchObject({ state: 'review' });
    creditEconomics.remainingCreditMinor = 5000;
    creditEconomics.openReceivablesMinor['next-invoice'] = 50000;
    await f.run();
    expect(await f.state(credit)).toMatchObject({ state: 'synced', evidence: { expected: { economics: creditEconomics } } });
    await db('invoices').where({ tenant: f.tenant, invoice_id: targetInvoiceId }).update({ status: 'cancelled' });
    expect(await f.state(credit)).toMatchObject({ state: 'review' });
    creditEconomics.openReceivablesMinor['next-invoice'] = 0;
    await f.run();
    expect(await f.state(credit)).toMatchObject({ state: 'synced', evidence: { expected: { economics: creditEconomics } } });
    expect([...f.remote.values()].map(record => record.step).sort()).toEqual([
      'correction', 'correction', 'credit_application', 'credit_restoration',
    ]);
  }, 60_000);

  it('T025 holds an outstanding application until exhausted remote credit is corrected', async () => {
    const f = await reconciliationFixture('split');
    const [, credit] = f.operations;
    const economics = f.observedAmounts.get(credit.op_id)!;
    economics.remainingCreditMinor = 0;
    await f.run();
    const shortage = { field: 'remainingCreditMinor', expected: 5000, observed: 0 };
    expect(await f.state(credit)).toMatchObject({
      state: 'review', evidence: { differences: [shortage] },
    });
    const exceptions = () => db('workflow_tasks').where({ tenant: f.tenant })
      .whereRaw("context_data->>'entity_id' = ?", [credit.op_id]);
    const original = await exceptions().where({ status: 'pending' }).first();
    expect(original).toBeDefined();

    const targetInvoiceId = await drawReconciliationCredit(f);
    await f.map('invoice', targetInvoiceId, 'next-invoice');
    economics.openReceivablesMinor['next-invoice'] = 50000;
    const [application] = await algapayAdjustmentTables(db, f.tenant).effects().findMany({ effect_kind: 'credit_application' });
    const write = vi.fn(f.provider.write);
    const inspect = vi.fn(f.provider.inspectCreditApplication!);
    const provider = { ...f.provider, write, inspectCreditApplication: inspect };
    await f.run(db, provider);
    expect(f.lookups).toContain(application.effect_id);
    expect(inspect).toHaveBeenCalledTimes(1);
    expect(write).not.toHaveBeenCalled();
    expect(await f.state(credit)).toMatchObject({
      state: 'review', reason: 'credit_application_evidence_incompatible', evidence: { differences: [shortage] },
    });
    expect(await exceptions().where({ status: 'pending' })).toMatchObject([{
      task_id: original.task_id, context_data: { creditApplication: {
        amountMinor: 5000, expectedAvailableCreditMinor: 5000, observedAvailableCreditMinor: 0,
      } },
    }]);

    f.setUnavailable(true);
    await f.run(db, provider);
    expect(write).not.toHaveBeenCalled();
    expect(await f.state(credit)).toMatchObject({
      state: 'review', reason: 'credit_application_evidence_unavailable', evidence: { differences: [shortage] },
    });
    expect(await exceptions().where({ status: 'pending' })).toMatchObject([{ task_id: original.task_id }]);

    f.setUnavailable(false);
    economics.remainingCreditMinor = 5000;
    const originalNote = f.remote.get(credit.algapay_effect_id!)!;
    const corrected = { ...originalNote, version: '2' };
    f.remote.set(corrected.reference, corrected);
    await updateAccountingSyncSettings(db, f.tenant, { autoSyncEnabled: true });
    const adapter = {
      type: f.scope.adapterType, capabilities: () => ({ supportsChangePolling: true }),
      fetchChanges: async () => ({
        changes: [{ entityType: corrected.entityType, externalId: corrected.remoteId, deleted: false,
          syncToken: corrected.version, adjustmentReference: corrected.reference }],
        fetchedAt: host.clock.now().toISOString(), truncated: false,
      }),
    } as unknown as AccountingExportAdapter;
    expect(await runAccountingSyncCycle({ ...f.scope, adapter, force: true }))
      .toMatchObject({ status: 'succeeded', stats: { paymentsApplied: 0, paymentsReversed: 0 } });
    const row = () => f.rows().where({ op_id: credit.op_id }).first();
    const pending = [{ id: corrected.remoteId, version: '2', previouslyVerifiedVersion: '1' }];
    expect(await row()).toMatchObject({ state: 'blocked', pending_inbound: pending });
    const snapshot = async () => ({
      payments: await f.payments(), credits: await f.credits(), commands: await f.cashCommands(),
      allocations: await db('credit_allocations').where({ tenant: f.tenant }).orderBy('allocation_id'),
    });
    const before = await snapshot();
    const writesBefore = f.writes.length;
    const service = new WorkflowTaskSyncExceptionService(db, f.tenant);
    const openBefore = await service.countOpen(f.scope.targetRealm);
    for (const proof of ['unavailable', 'stale', 'wrong-destination', 'wrong-source', 'wrong-tax'] as const) {
      await f.run(db, {
        ...provider,
        observe: async request => {
          const observed = await provider.observe(request);
          if (!observed || request.binding.operationId !== credit.op_id || proof === 'unavailable') return;
          if (proof === 'stale') return { ...observed, records: [originalNote] };
          if (proof === 'wrong-destination') return { ...observed, binding: { ...observed.binding, organisationId: 'other-company' } };
          if (proof === 'wrong-source') return { ...observed, economics: { ...observed.economics, sourcePaymentMinor: 49999 } };
          return { ...observed, economics: { ...observed.economics, taxReductionMinor: 0 } };
        },
      });
      expect(write).not.toHaveBeenCalled();
      expect(await row()).toMatchObject({ state: 'review', pending_inbound: pending });
    }

    const observe = provider.observe;
    const repair = { ...provider, observe: async (request: Parameters<typeof observe>[0]) =>
      f.writes.length === writesBefore ? observe(request) : undefined };
    await Promise.all([f.run(db, repair), f.run(db, repair)]);
    expect(write).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ step: 'credit_application', reference: application.effect_id }),
      expect.objectContaining({ creditNoteVersion: '2', availableCreditMinor: 5000, invoiceOpenMinor: 50000, compatible: true }),
    );
    const unverified = await row();
    expect(unverified).toMatchObject({
      state: 'review', reason: 'provider_evidence_unavailable_or_conflicting', pending_inbound: [],
    });
    expect(await f.ledger.findByAlgaId('algapay_adjustment_effect', corrected.effectId, f.scope.targetRealm))
      .toMatchObject({ external_entity_id: corrected.remoteId, metadata: { syncToken: '2' } });
    await f.run(db, provider);
    expect(await snapshot()).toEqual(before);
    captureReconciliationEvidence({
      scenario: 'first draw after polled correction', providerWritesBefore: writesBefore, providerWritesAfter: f.writes.length,
      availableBeforeWriteMinor: 5000, providerEconomics: economics, pendingBefore: pending.length,
      pendingAfter: unverified.pending_inbound.length, stateBeforeReadback: unverified.state,
      stateAfterReadback: (await row()).state, openBefore, openAfter: await service.countOpen(f.scope.targetRealm),
      localRowsBeforeAndAfter: { payments: before.payments.length, credits: before.credits.length,
        refunds: before.commands.length, allocations: before.allocations.length },
    });
    expect(await f.state(credit)).toMatchObject({
      state: 'synced', evidence: { differences: [], observed: { economics: {
        remainingCreditMinor: 0, openReceivablesMinor: { 'next-invoice': 45000 },
      } } },
    });
    expect(await exceptions().where({ status: 'completed' })).toMatchObject([{ task_id: original.task_id }]);

    economics.openReceivablesMinor['next-invoice'] = 44999;
    await f.run(db, provider);
    expect(await f.state(credit)).toMatchObject({
      state: 'review', reason: 'accounting_economics_mismatch',
      evidence: { differences: [{ field: 'openReceivablesMinor.next-invoice', deltaMinor: '-1' }] },
    });
    expect(write).toHaveBeenCalledTimes(1);
  }, 60_000);

  it('T025 recovers an accepted application even when the provider credit has already been consumed', async () => {
    const f = await reconciliationFixture('split');
    const [, credit] = f.operations;
    await f.run();
    const targetInvoiceId = await drawReconciliationCredit(f);
    await f.map('invoice', targetInvoiceId, 'next-invoice');
    const [application] = await algapayAdjustmentTables(db, f.tenant).effects().findMany({ effect_kind: 'credit_application' });
    const note = f.remote.get(credit.algapay_effect_id!)!;
    const accepted = f.recordFor({
      binding: note.binding, step: 'credit_application', reference: application.effect_id,
      effectId: application.effect_id, source: credit.payload!, amountMinor: 5000,
      prerequisiteIds: { creditNote: note.remoteId, invoice: 'next-invoice' },
    });
    f.remote.set(accepted.reference, accepted);
    const economics = f.observedAmounts.get(credit.op_id)!;
    economics.remainingCreditMinor = 0;
    economics.openReceivablesMinor['next-invoice'] = 45000;
    const write = vi.fn(f.provider.write);
    const inspect = vi.fn(async () => undefined);
    await f.run(db, { ...f.provider, write, inspectCreditApplication: inspect });
    expect(write).not.toHaveBeenCalled();
    expect(inspect).not.toHaveBeenCalled();
    expect(f.lookups).toContain(accepted.reference);
    expect(await f.ledger.findByAlgaId('algapay_credit_application', accepted.effectId, f.scope.targetRealm))
      .toMatchObject({ external_entity_id: accepted.remoteId });
    expect(await f.state(credit)).toMatchObject({ state: 'synced', evidence: { differences: [] } });
  }, 60_000);

  it.each(['verified', 'conflicting'] as const)('T025 recovers a partial draw before an updated mapped note echo releases the next draw (%s)', async echoKind => {
    const f = await reconciliationFixture('split');
    const [, credit] = f.operations;
    const noteRef = credit.algapay_effect_id!;
    await f.run();
    expect(await f.state(credit)).toMatchObject({ state: 'synced' });
    const originalNote = f.remote.get(noteRef)!;
    const targetInvoiceId = await drawReconciliationCredit(f, 2000);
    await runWithTenant(f.tenant, () =>
      applyCreditToInvoiceInternal(f.tenant, f.user, f.clientId, targetInvoiceId, 3000));
    await f.map('invoice', targetInvoiceId, 'next-invoice');
    const economics = f.observedAmounts.get(credit.op_id)!;
    economics.openReceivablesMinor['next-invoice'] = 50000;
    const snapshot = async () => ({
      payments: await f.payments(), credits: await f.credits(), commands: await f.cashCommands(),
      allocations: await db('credit_allocations').where({ tenant: f.tenant }).orderBy('allocation_id'),
      invoices: await db('invoices').where({ tenant: f.tenant }).orderBy('invoice_id'),
      effects: await db('algapay_adjustment_effects').where({ tenant: f.tenant }).orderBy('effect_id'),
    });
    const before = await snapshot();
    const writesBefore = [...f.writes];
    const worker = await createTestDbConnection({ databaseName, recreate: false, runSeeds: false });
    const applications = new Map<string, AdjustmentAccountingStepRequest>();
    const write: AdjustmentAccountingProvider['write'] = async (request, evidence) => {
      await f.provider.write(request, evidence);
      if (request.step === 'credit_application') {
        applications.set(request.reference, request);
        f.remote.set(noteRef, { ...originalNote, version: String(applications.size + 1) });
      }
    };
    await expect(f.run(worker, {
      ...f.provider,
      write: async (request, evidence) => {
        await write(request, evidence);
        await worker.destroy();
      },
    })).rejects.toThrow();
    expect(applications.size).toBe(1);
    const [first] = applications.keys();
    expect(applications.get(first)!.amountMinor).toBe(2000);
    const draws = before.effects.filter(effect => effect.effect_kind === 'credit_application');
    expect(draws).toHaveLength(2);
    const second = draws.find(effect => effect.effect_id !== first)!.effect_id;
    expect(await f.ledger.findByAlgaId('algapay_credit_application', first, f.scope.targetRealm)).toBeUndefined();
    expect(await snapshot()).toEqual(before);
    const updated = f.remote.get(noteRef)!;
    const inbound = {
      entityType: updated.entityType, externalId: updated.remoteId, deleted: false, syncToken: updated.version,
    } satisfies AccountingExternalChange;
    expect(await filterAdjustmentEchoes(f.scope, [inbound])).toEqual([]);
    const creditRow = () => f.rows().where({ op_id: credit.op_id }).first();
    expect(await creditRow()).toMatchObject({ state: 'review', pending_inbound: [{
      id: updated.remoteId, previouslyVerifiedVersion: '1', version: '2',
    }] });
    await f.rows().update({ lease_until: db.raw("clock_timestamp() - interval '1 second'") });

    const beforeSecond: unknown[] = [];
    const provider: AdjustmentAccountingProvider = {
      ...f.provider,
      observe: async request => {
        for (const step of request.steps.filter(step => step.step === 'credit_application')) {
          const accepted = applications.get(step.reference);
          if (!accepted || (echoKind === 'conflicting' && step.reference === first) ||
            !isDeepStrictEqual(step.prerequisiteIds, accepted.prerequisiteIds) ||
            step.amountMinor !== accepted.amountMinor) return;
        }
        return f.provider.observe(request);
      },
      write: async (request, evidence) => {
        expect(request.reference).toBe(second);
        expect(await snapshot()).toEqual(before);
        expect(await creditRow()).toMatchObject({ state: 'syncing', pending_inbound: [] });
        expect(await f.ledger.findByAlgaId('algapay_credit_application', first, f.scope.targetRealm))
          .toMatchObject({ external_entity_id: f.remote.get(first)!.remoteId });
        expect(await f.ledger.findByAlgaId('algapay_adjustment_effect', noteRef, f.scope.targetRealm))
          .toMatchObject({ metadata: { syncToken: '2' } });
        const { evidence: journal } = await db('algapay_accounting_evidence').where({
          tenant: f.tenant, op_id: credit.op_id, kind: 'inbound_identity_verified',
        }).first('evidence');
        expect(journal).toMatchObject({
          inbound: [{ id: updated.remoteId, version: '2' }],
          records: expect.arrayContaining([updated, f.remote.get(first)]),
        });
        beforeSecond.push({
          kind: 'inbound_identity_verified', observedVersions: journal.inbound.map((issue: { version: string }) => issue.version),
          verifiedSteps: journal.records.map((record: AdjustmentAccountingRemoteRecord) => record.step),
          remainingCreditMinor: journal.remainingCreditMinor,
        });
        expect(evidence).toMatchObject({
          creditNoteVersion: '2', availableCreditMinor: 5000 - applications.get(first)!.amountMinor!,
        });
        await write(request, evidence);
        // An accepted draw and an explained echo still require a complete economic read-back.
        f.setUnavailable(true);
      },
    };
    const restarted = await createTestDbConnection({ databaseName, recreate: false, runSeeds: false });
    try {
      await Promise.all([f.run(restarted, provider), f.run(db, provider)]);
    } finally {
      await restarted.destroy();
    }
    expect(await f.ledger.findByAlgaId('algapay_credit_application', first, f.scope.targetRealm))
      .toMatchObject({ external_entity_id: f.remote.get(first)!.remoteId });
    expect(f.lookups.filter(ref => ref === first)).toHaveLength(2);
    expect(await snapshot()).toEqual(before);
    if (echoKind === 'conflicting') {
      expect(f.writes).toEqual([...writesBefore, first]);
      expect(await creditRow()).toMatchObject({ state: 'review', pending_inbound: [{ version: '2' }] });
    } else {
      expect(f.writes).toEqual([...writesBefore, first, second]);
      expect(await f.state(credit)).toMatchObject({ state: 'review', reason: 'provider_evidence_unavailable_or_conflicting' });
      f.setUnavailable(false);
      await f.run(db, provider);
      expect(f.writes).toEqual([...writesBefore, first, second]);
      expect(await f.state(credit)).toMatchObject({ state: 'synced', evidence: { differences: [], observed: { economics: {
        remainingCreditMinor: 0, openReceivablesMinor: { 'original-invoice': 0, 'next-invoice': 45000 },
      } } } });
      expect(await snapshot()).toEqual(before);
    }
    const final = await snapshot();
    const state = await creditRow();
    const summarize = (local: typeof before) => ({
      payments: local.payments.length, credits: local.credits.length, refundCommands: local.commands.length,
      allocations: local.allocations.length,
      paidMinor: local.payments.reduce((total, row) => total + Number(row.amount), 0),
      creditBalancesMinor: local.credits.map(row => Number(row.remaining_amount)).sort((a, b) => a - b),
      nextReceivableMinor: 50000 - Number(local.invoices.find(row => row.invoice_id === targetInvoiceId)!.credit_applied),
    });
    captureReconciliationEvidence({
      scenario: 'updated mapped note', echoKind, beforeSecond,
      providerWrites: { beforeDraws: writesBefore.length, afterCrash: writesBefore.length + 1, afterRepair: f.writes.length,
        firstDraw: f.writes.filter(ref => ref === first).length, secondDraw: f.writes.filter(ref => ref === second).length },
      localBefore: summarize(before), localAfter: summarize(final),
      state: state.state, pendingVersions: state.pending_inbound.map((issue: { version: string }) => issue.version),
      providerEconomics: economics,
    });
  }, 60_000);

  it.each(['verified', 'conflicting'] as const)('T025 recovers an accepted draw before restoration (%s)', async echoKind => {
    const f = await reconciliationFixture('split');
    const [, credit] = f.operations;
    const noteRef = credit.algapay_effect_id!;
    await f.run();
    const originalNote = f.remote.get(noteRef)!;
    const targetInvoiceId = await drawReconciliationCredit(f);
    await f.map('invoice', targetInvoiceId, 'next-invoice');
    const economics = f.observedAmounts.get(credit.op_id)!;
    economics.openReceivablesMinor['next-invoice'] = 50000;
    const initialWrites = f.writes.length;
    let acceptedDraw: AdjustmentAccountingStepRequest | undefined;
    const worker = await createTestDbConnection({ databaseName, recreate: false, runSeeds: false });
    await expect(f.run(worker, {
      ...f.provider,
      write: async (request, evidence) => {
        await f.provider.write(request, evidence);
        acceptedDraw = request;
        f.remote.set(noteRef, { ...originalNote, version: '2' });
        await worker.destroy();
      },
    })).rejects.toThrow();
    expect(acceptedDraw).toMatchObject({ step: 'credit_application', amountMinor: 5000 });
    const draw = acceptedDraw!;
    const remoteDraw = f.remote.get(draw.reference)!;
    expect(await f.ledger.findByAlgaId('algapay_credit_application', draw.effectId, f.scope.targetRealm)).toBeUndefined();
    expect(await filterAdjustmentEchoes(f.scope, [{
      entityType: originalNote.entityType, externalId: originalNote.remoteId, deleted: false, syncToken: '2',
    }])).toEqual([]);
    await db.transaction(trx => reverseCreditApplicationsForInvoice(trx, f.tenant, targetInvoiceId, null, 'fixture'));
    const local = async () => ({
      payments: await f.payments(), credits: await f.credits(), commands: await f.cashCommands(),
      allocations: await db('credit_allocations').where({ tenant: f.tenant }).orderBy('allocation_id'),
      invoice: await db('invoices').where({ tenant: f.tenant, invoice_id: targetInvoiceId }).first(),
    });
    const before = await local();
    expect(Number(before.invoice.credit_applied)).toBe(0);
    expect(before.credits.some(row => Number(row.remaining_amount) === 5000)).toBe(true);
    const row = () => f.rows().where({ op_id: credit.op_id }).first();
    await f.rows().update({ lease_until: db.raw("clock_timestamp() - interval '1 second'") });
    const restorations: string[] = [];
    const provider: AdjustmentAccountingProvider = {
      ...f.provider,
      observe: async request => {
        const step = request.steps.find(step => step.step === 'credit_application');
        if (step && (echoKind === 'conflicting' || step.amountMinor !== draw.amountMinor ||
          !isDeepStrictEqual(step.prerequisiteIds, draw.prerequisiteIds))) return;
        return f.provider.observe(request);
      },
      write: async (request, evidence) => {
        expect(request).toMatchObject({
          step: 'credit_restoration', amountMinor: 5000,
          prerequisiteIds: { creditNote: originalNote.remoteId, invoice: 'next-invoice', application: remoteDraw.remoteId },
        });
        expect(await row()).toMatchObject({ state: 'syncing', pending_inbound: [] });
        expect(await f.ledger.findByAlgaId('algapay_adjustment_effect', noteRef, f.scope.targetRealm))
          .toMatchObject({ metadata: { syncToken: '2' } });
        expect(await local()).toEqual(before);
        restorations.push(request.reference);
        await f.provider.write(request, evidence);
        economics.remainingCreditMinor += request.amountMinor!;
        economics.openReceivablesMinor['next-invoice'] += request.amountMinor!;
        f.remote.set(noteRef, { ...originalNote, version: '3' });
        f.setUnavailable(true);
      },
    };
    const restarted = await createTestDbConnection({ databaseName, recreate: false, runSeeds: false });
    try {
      await Promise.all([f.run(restarted, provider), f.run(db, provider)]);
    } finally {
      await restarted.destroy();
    }
    expect(await f.ledger.findByAlgaId('algapay_credit_application', draw.effectId, f.scope.targetRealm))
      .toMatchObject({ external_entity_id: remoteDraw.remoteId });
    expect(f.writes.filter(ref => ref === draw.reference)).toHaveLength(1);
    expect(await row()).toMatchObject({ state: 'review' });
    if (echoKind === 'verified') {
      expect(restorations).toHaveLength(1);
      expect(await row()).toMatchObject({ reason: 'provider_evidence_unavailable_or_conflicting' });
      f.setUnavailable(false);
      await f.run(db, provider);
      expect(await f.state(credit)).toMatchObject({ state: 'synced', evidence: { differences: [], observed: { economics: {
        remainingCreditMinor: 5000, openReceivablesMinor: { 'original-invoice': 0, 'next-invoice': 50000 },
      } } } });
    } else {
      expect(restorations).toHaveLength(0);
      expect(await row()).toMatchObject({ pending_inbound: [{ version: '2' }] });
    }
    expect(f.writes).toHaveLength(initialWrites + 1 + restorations.length);
    expect(await local()).toEqual(before);
    captureReconciliationEvidence({
      scenario: 'accepted draw before restoration', echoKind, initialWrites, writesAfterCrash: initialWrites + 1,
      writesAfterRepair: f.writes.length, drawWrites: 1, restorationWrites: restorations.length,
      localCreditMinor: 5000, localTargetDueMinor: 50000, localPostingUnchanged: true,
      finalState: (await row()).state, providerEconomics: economics,
    });
  }, 60_000);

  it.each([
    'available', 'outage', 'orphan', 'orphan-without-organisation', 'orphan-replay', 'multiple-versions', 'orphan-multiple-versions',
    'orphan-multiple-versions-with-unrelated',
  ] as const)('T025 quarantines disputed attested owners (%s)', async identity => {
    const f = await reconciliationFixture('split');
    const [a, b] = f.operations;
    await f.run();
    const unrelated = await reconciliationFixture('repayment', 'xero');
    await unrelated.run();
    const outside = await unrelated.rows().first();
    expect(outside).toMatchObject({ state: 'synced' });
    for (const operation of [a, b]) expect(await f.state(operation)).toMatchObject({ state: 'synced' });

    const orphan = identity.startsWith('orphan');
    const replay = identity === 'orphan-replay';
    const multipleVersions = identity.includes('multiple-versions');
    const preserveUnrelated = identity === 'orphan-multiple-versions-with-unrelated';
    const [mapped, attested] = orphan ? [a, b] : [b, a];
    const note = f.remote.get(mapped.algapay_effect_id!)!;
    const change = {
      entityType: note.entityType, externalId: note.remoteId, deleted: false, syncToken: note.version,
      adjustmentReference: attested.algapay_effect_id!,
    } satisfies AccountingExternalChange;
    const writes = [...f.writes];
    const ownerRow = (op: AccountingSyncOperation) => f.rows().where({ op_id: op.op_id }).first();
    const assertConflict = async (orphan = false) => {
      for (const operation of orphan ? [attested] : [a, b]) {
        expect(await ownerRow(operation)).toMatchObject({
          state: 'review', reason: 'inbound_adjustment_identity_conflict', pending_inbound: expect.arrayContaining([expect.objectContaining({
            id: note.remoteId, reference: change.adjustmentReference, identityConflict: true,
          })]),
        });
        expect(await db('workflow_tasks').where({ tenant: f.tenant, status: 'pending' })
          .whereRaw("context_data->>'entity_id' = ?", [operation.op_id])).toMatchObject([{
          context_data: { ownerAction: 'resolve_provider_identity_conflict' },
        }]);
        expect(await db('algapay_accounting_evidence').where({
          tenant: f.tenant, op_id: operation.op_id, kind: 'inbound_review',
        })).toEqual(expect.arrayContaining([expect.objectContaining({ evidence: expect.objectContaining({ ownershipConflict: expect.objectContaining({
          mappedOperationIds: orphan ? [] : [mapped.op_id], referenceOperationId: attested.op_id,
        }) }) })]));
      }
    };

    const targetInvoiceId = await drawReconciliationCredit(f);
    await f.map('invoice', targetInvoiceId, 'next-invoice');
    f.observedAmounts.get(b.op_id)!.openReceivablesMinor['next-invoice'] = 50000;
    const snapshot = async () => ({
      payments: await f.payments(), credits: await f.credits(), commands: await f.cashCommands(),
      allocations: await db('credit_allocations').where({ tenant: f.tenant }).orderBy('allocation_id'),
    });
    const before = await snapshot();
    const mapping = () => db('tenant_external_entity_mappings').where({
      tenant: f.tenant, alga_entity_type: 'algapay_adjustment_effect', external_entity_id: note.remoteId,
      integration_type: f.scope.adapterType, external_realm_id: f.scope.targetRealm,
    });
    const originalMapping = await mapping().first('metadata');
    if (orphan) {
      const metadata = { ...originalMapping.metadata };
      if (identity === 'orphan-without-organisation') delete metadata.organisationId;
      await mapping().update({ alga_entity_id: randomUUID(), metadata });
    }
    await updateAccountingSyncSettings(db, f.tenant, { autoSyncEnabled: true });
    let changes: AccountingExternalChange[] = [];
    let fetchedAt = '2026-12-30T00:00:00.000Z';
    let providerEnabled = false;
    const fetchChanges = vi.fn(async (_tenant: string, _since: string) => ({ changes, fetchedAt, truncated: false }));
    const adapter = {
      type: f.scope.adapterType, capabilities: () => ({ supportsChangePolling: true }), fetchChanges,
      adjustmentAccounting: async () => providerEnabled ? f.provider : undefined,
    } as unknown as AccountingExportAdapter;
    const cycle = () => runAccountingSyncCycle({ ...f.scope, adapter, force: true });
    // Establish the original cursor without triggering pending delivery.
    expect(await cycle()).toMatchObject({ status: 'succeeded' });
    changes = [change];
    fetchedAt = '2026-12-30T00:10:00.000Z';
    providerEnabled = true;
    if (identity === 'outage') {
      unavailableQbo.add(f.tenant);
      try {
        const failed = await cycle();
        expect(failed).toMatchObject({ status: 'failed' });
        expect(await db('accounting_sync_cycles').where({ tenant: f.tenant, cycle_id: failed.cycleId }).first())
          .toMatchObject({ cursor_before: new Date('2026-12-30T00:00:00.000Z'), cursor_after: null });
        expect(f.writes).toEqual(writes);
      } finally {
        unavailableQbo.delete(f.tenant);
      }
    }
    const recovered = await cycle();
    expect(recovered).toMatchObject({ status: 'succeeded', stats: { paymentsApplied: 0, paymentsReversed: 0 } });
    expect(await db('accounting_sync_cycles').where({ tenant: f.tenant, cycle_id: recovered.cycleId }).first())
      .toMatchObject({ cursor_after: new Date(fetchedAt) });
    if (identity === 'outage') expect(fetchChanges.mock.calls[2][1]).toBe(fetchChanges.mock.calls[1][1]);
    await Promise.all([f.run(), f.run()]);
    await assertConflict(orphan);
    if (orphan) {
      expect(await db('workflow_tasks').where({ tenant: f.tenant, status: 'pending' })
        .whereRaw("context_data->>'entity_type' = ?", ['algapay_adjustment_inbound']))
        .toMatchObject([{ context_data: { remote: { id: note.remoteId } } }]);
      expect(f.writes).toEqual(writes);
      expect(await unrelated.rows().first()).toEqual(outside);
      await mapping().update({ alga_entity_id: mapped.algapay_effect_id, metadata: originalMapping.metadata });
      if (replay) {
        fetchedAt = '2026-12-30T00:20:00.000Z';
        expect(await cycle()).toMatchObject({ status: 'succeeded', stats: { paymentsApplied: 0, paymentsReversed: 0 } });
        await assertConflict(false);
        expect((await ownerRow(attested)).pending_inbound).toHaveLength(2);
      }
    }
    if (multipleVersions) {
      changes = [{ ...change, syncToken: 'disputed-2' }];
      fetchedAt = '2026-12-30T00:25:00.000Z';
      // For the orphan case both versions must arrive before the mapping repair.
      if (orphan) await mapping().update({ alga_entity_id: randomUUID() });
      if (preserveUnrelated) changes.push({ ...change, syncToken: 'unrelated', adjustmentReference: randomUUID() });
      expect(await cycle()).toMatchObject({ status: 'succeeded', stats: { paymentsApplied: 0, paymentsReversed: 0 } });
      if (orphan) await mapping().update({ alga_entity_id: mapped.algapay_effect_id, metadata: originalMapping.metadata });
      for (const owner of orphan ? [attested] : [a, b]) {
        expect((await ownerRow(owner)).pending_inbound.map((issue: { version: string }) => issue.version))
          .toEqual([change.syncToken, 'disputed-2']);
      }
    }
    await assertConflict(orphan && !replay);
    expect(await unrelated.rows().first()).toEqual(outside);
    expect(f.writes).toEqual(writes);
    expect(await snapshot()).toEqual(before);
    const corrected = { ...note, version: '2' };
    f.remote.set(note.reference, corrected);
    const correctedChange = { ...change, syncToken: corrected.version, adjustmentReference: corrected.reference };
    if (replay) {
      changes = [correctedChange];
      fetchedAt = '2026-12-30T00:30:00.000Z';
      providerEnabled = false;
      expect(await cycle()).toMatchObject({ status: 'succeeded', stats: { paymentsApplied: 0, paymentsReversed: 0 } });
    } else {
      expect(await filterAdjustmentEchoes(f.scope, [correctedChange])).toEqual([]);
    }
    const oneSided = {
      ...f.provider,
      lookup: async (request: AdjustmentAccountingStepRequest) => request.binding.operationId === attested.op_id
        ? { kind: 'unavailable' as const } : f.provider.lookup(request),
    };
    await f.run(db, oneSided);
    if (replay || multipleVersions) {
      for (const proof of ['stale', 'wrong-organisation', 'contradictory'] as const) {
        await Promise.all([f.run(db, {
          ...f.provider,
          lookup: async request => {
            if (proof === 'stale' && request.reference === note.reference) return { kind: 'found', record: note };
            if (request.binding.operationId !== attested.op_id) return f.provider.lookup(request);
            const record = f.remote.get(request.reference)!;
            if (proof === 'wrong-organisation') return { kind: 'found', record: {
              ...record, binding: { ...record.binding, organisationId: 'other-company' },
            } };
            if (proof === 'contradictory') return { kind: 'found', record: { ...record, remoteId: note.remoteId } };
            return f.provider.lookup(request);
          },
        }), f.run(db, oneSided)]);
        await assertConflict(orphan && !replay);
        expect(f.writes).toEqual(writes);
      }
    }
    await assertConflict(orphan && !replay);
    expect(f.writes).toEqual(writes);
    expect(await snapshot()).toEqual(before);

    captureReconciliationEvidence({
      scenario: 'conflicting operation owners', identity,
      cursorRetained: identity === 'outage', orphanQuarantined: orphan,
      mappedOwner: mapped === a ? 'A' : 'B', attestedReferenceOwner: attested === a ? 'A' : 'B', genericImports: 0, writesBefore: writes.length, writesAfter: f.writes.length,
      owners: await Promise.all([a, b].map(async (owner, index) => {
        const row = await f.rows().where({ op_id: owner.op_id }).first();
        return { owner: index === 0 ? 'A' : 'B', state: row.state, reason: row.reason,
          pendingConflicts: row.pending_inbound.filter((issue: { identityConflict?: boolean }) => issue.identityConflict).length };
      })),
      unrelatedDestination: (await unrelated.rows().first()).state,
    });

    const application = (await algapayAdjustmentTables(db, f.tenant).effects()
      .findMany({ effect_kind: 'credit_application' }))[0];
    const journal = (op: AccountingSyncOperation) => db('algapay_accounting_evidence').where({
      tenant: f.tenant, op_id: op.op_id, kind: 'inbound_ownership_verified',
    });
    const service = new WorkflowTaskSyncExceptionService(db, f.tenant);
    const inboundTask = () => db('workflow_tasks').where({ tenant: f.tenant })
      .whereRaw("context_data->>'entity_type' = ?", ['algapay_adjustment_inbound']).first();
    const standalone = await inboundTask();
    const openBefore = await service.countOpen(f.scope.targetRealm);
    expect(openBefore).toBe(orphan ? 3 : 2);
    const repairedProvider = {
      ...f.provider,
      write: async (...args: Parameters<AdjustmentAccountingProvider['write']>) => {
        for (const operation of [a, b]) {
          expect(await journal(operation)).toMatchObject([{ evidence: {
            mapped: { kind: 'found', record: corrected },
            reference: { kind: 'found', record: f.remote.get(attested.algapay_effect_id!) },
          } }]);
          expect(await f.rows().where({ op_id: operation.op_id }).first())
            .toMatchObject({ pending_inbound: [] });
        }
        expect(await f.ledger.findByAlgaId('algapay_adjustment_effect', note.effectId, f.scope.targetRealm))
          .toMatchObject({ metadata: { syncToken: corrected.version } });
        await f.provider.write(...args);
      },
    };
    await Promise.all([f.run(db, repairedProvider), f.run(db, repairedProvider)]);
    for (const operation of [a, b]) {
      expect(await f.state(operation)).toMatchObject({ state: 'synced', evidence: { differences: [] } });
      const entries = await journal(operation);
      expect(entries).toHaveLength(1);
      if (multipleVersions && (!orphan || operation === attested)) {
        expect(entries[0].evidence.inbound).toEqual(expect.arrayContaining(
          [change.syncToken, 'disputed-2'].map(version => expect.objectContaining({
            id: note.remoteId, version, reference: attested.algapay_effect_id,
          })),
        ));
      }
    }
    expect(f.writes).toEqual([...writes, application.effect_id]);
    expect(await snapshot()).toEqual(before);
    expect(await unrelated.rows().first()).toEqual(outside);
    const pendingAfter = await Promise.all([a, b].map(async owner => (await ownerRow(owner)).pending_inbound));
    expect(pendingAfter).toEqual([[], []]);
    expect(await filterAdjustmentEchoes(f.scope, [correctedChange])).toEqual([]);
    await Promise.all([f.run(db, repairedProvider), f.run(db, repairedProvider)]);
    expect(f.writes).toEqual([...writes, application.effect_id]);
    for (const owner of [a, b]) expect(await journal(owner)).toHaveLength(1);
    const openAfter = await service.countOpen(f.scope.targetRealm);
    expect(openAfter).toBe(preserveUnrelated ? 1 : 0);
    if (orphan) expect(await inboundTask()).toMatchObject({
      task_id: standalone.task_id, status: preserveUnrelated ? 'pending' : 'completed', context_data: {
        unresolved_observations: preserveUnrelated
          ? [expect.objectContaining({ remote: expect.objectContaining({ version: 'unrelated' }) })] : [],
        remote: standalone.context_data.remote,
        resolution_evidence: multipleVersions ? expect.arrayContaining(
          [change.syncToken, 'disputed-2'].map(version => expect.objectContaining({
            mapped: { kind: 'found', record: corrected },
            observations: [expect.objectContaining({ remote: expect.objectContaining({ version }) })],
          })),
        ) : [expect.objectContaining({ mapped: { kind: 'found', record: corrected } })],
      },
    });
    captureReconciliationEvidence({
      scenario: 'corrected operation owners', identity, disputedVersions: multipleVersions ? 2 : 1, recovered: ['A', 'B'], providerWrites: f.writes.length,
      openBefore, openAfter, standaloneStatus: orphan ? (await inboundTask()).status : null,
      pendingAfter: pendingAfter.map(issues => issues.length), localPostingUnchanged: true,
      localRowsBeforeAndAfter: { payments: before.payments.length, credits: before.credits.length,
        refunds: before.commands.length, allocations: before.allocations.length },
    });
  }, 60_000);

  it.each(['verified', 'unchanged-version', 'previously-verified-version', 'unavailable', 'conflicting', 'deleted-observation', 'separate-standalone'] as const)(
    'T025 revalidates a repaired same-owner mapping (%s)', async proof => {
      const f = await reconciliationFixture('split');
      const [, credit] = f.operations;
      await f.run();
      expect(await f.state(credit)).toMatchObject({ state: 'synced' });
      const writes = [...f.writes];
      const issued = f.remote.get(credit.algapay_effect_id!)!;
      if (proof === 'previously-verified-version') {
        f.remote.set(issued.reference, { ...issued, version: 'validated-before-orphan' });
        await f.run();
        expect(await f.state(credit)).toMatchObject({ state: 'synced', evidence: { differences: [] } });
        expect(await db('algapay_accounting_steps').where({ tenant: f.tenant, op_id: credit.op_id }).first())
          .toMatchObject({ remote_record: { version: issued.version } });
      }
      const note = f.remote.get(issued.reference)!;
      const unchangedVersion = proof === 'unchanged-version' || proof === 'previously-verified-version';
      const mapping = () => db('tenant_external_entity_mappings').where({
        tenant: f.tenant, integration_type: f.scope.adapterType, external_realm_id: f.scope.targetRealm,
        alga_entity_type: 'algapay_adjustment_effect', external_entity_id: note.remoteId,
      });
      const original = await mapping().first('alga_entity_id', 'metadata');
      expect(original.metadata.syncToken).toBe(note.version);
      const metadata = { ...original.metadata };
      delete metadata.organisationId;
      await mapping().update({ alga_entity_id: randomUUID(), metadata });

      const change = {
        entityType: note.entityType, externalId: note.remoteId, deleted: false,
        syncToken: note.version, adjustmentReference: note.reference,
      } satisfies AccountingExternalChange;
      expect(await filterAdjustmentEchoes(f.scope, [change])).toEqual([]);
      const row = () => f.rows().where({ op_id: credit.op_id }).first();
      const [dispute] = (await row()).pending_inbound;
      expect(dispute).toMatchObject({
        reference: note.reference, version: note.version,
        ownershipConflict: { mappedOperationIds: [], referenceOperationId: credit.op_id },
      });

      const service = new WorkflowTaskSyncExceptionService(db, f.tenant);
      const inboundTask = () => db('workflow_tasks').where({ tenant: f.tenant })
        .whereRaw("context_data->>'entity_type' = ? AND context_data->>'realm' = ?",
          ['algapay_adjustment_inbound', f.scope.targetRealm]).first();
      const standalone = await inboundTask();
      expect(standalone.status).toBe('pending');
      if (proof === 'verified') {
        await db('workflow_tasks').where({ tenant: f.tenant, task_id: standalone.task_id })
          .update({ context_data: db.raw("context_data - 'unresolved_observations'") });
      }
      if (proof === 'separate-standalone') {
        // The same record appears with a different reference that has no local owner.
        await filterAdjustmentEchoes(f.scope, [{ ...change, adjustmentReference: randomUUID(), syncToken: 'unrelated' }]);
        expect((await inboundTask()).task_id).toBe(standalone.task_id);
      }
      const otherRealm = { ...f.scope, targetRealm: 'company-b' };
      if (proof === 'separate-standalone') {
        accountingQbo.set(f.tenant, otherRealm.targetRealm);
        try {
          await filterAdjustmentEchoes(otherRealm, [change]);
          expect(await service.countOpen(otherRealm.targetRealm)).toBe(1);
        } finally {
          accountingQbo.set(f.tenant, f.scope.targetRealm);
        }
      }
      const openBefore = await service.countOpen(f.scope.targetRealm);
      expect(openBefore).toBe(2);

      const corrected = { ...note, version: unchangedVersion ? note.version : '2' };
      f.remote.set(note.reference, corrected);
      await f.run();
      expect((await row()).pending_inbound).toEqual([dispute]);
      await mapping().update(original);
      const echo = { ...change, syncToken: corrected.version };
      if (proof === 'deleted-observation') {
        expect(await filterAdjustmentEchoes(f.scope, [{ ...echo, deleted: true }])).toEqual([]);
      }
      expect(await filterAdjustmentEchoes(f.scope, [echo])).toEqual([]);
      const before = await row();
      const provider: AdjustmentAccountingProvider = {
        ...f.provider,
        lookup: async request => {
          if (request.reference !== note.reference) return f.provider.lookup(request);
          if (proof === 'unavailable') return { kind: 'unavailable' };
          if (proof === 'conflicting') {
            return { kind: 'found', record: { ...corrected, binding: { ...corrected.binding, organisationId: 'other-company' } } };
          }
          return f.provider.lookup(request);
        },
      };
      const economics = f.observedAmounts.get(credit.op_id)!;
      if (proof === 'previously-verified-version') {
        for (const invalid of ['identity', 'link', 'economics'] as const) {
          await f.run(db, {
            ...provider,
            lookup: async request => {
              const result = await provider.lookup(request);
              return invalid === 'identity' && request.reference === note.reference && result.kind === 'found'
                ? { kind: 'found', record: { ...result.record, remoteId: 'different-note' } } : result;
            },
            observe: async request => {
              const evidence = await provider.observe(request);
              if (!evidence || request.binding.operationId !== credit.op_id) return evidence;
              if (invalid === 'link') return { ...evidence, sourceIds: { ...evidence.sourceIds, invoice: 'different-invoice' } };
              if (invalid === 'economics') return {
                ...evidence, economics: { ...evidence.economics, remainingCreditMinor: economics.remainingCreditMinor - 1 },
              };
              return evidence;
            },
          });
          expect((await row()).pending_inbound).toEqual([dispute]);
          expect((await inboundTask()).status).toBe('pending');
          expect(f.writes).toEqual(writes);
        }
      }
      if (proof === 'verified') economics.remainingCreditMinor -= 1;
      await concurrentlyRepair(f, provider);
      const after = await row();
      if (proof === 'verified') {
        expect(after).toMatchObject({
          state: 'review', reason: 'accounting_economics_mismatch', pending_inbound: before.pending_inbound,
          evidence: { differences: [expect.objectContaining({ field: 'remainingCreditMinor' })] },
        });
        expect(await service.countOpen(f.scope.targetRealm)).toBe(2);
        expect((await mapping().first('metadata')).metadata.syncToken).toBe(note.version);
        economics.remainingCreditMinor += 1;
        await f.run(db, provider);
      }
      const journal = await db('algapay_accounting_evidence').where({
        tenant: f.tenant, op_id: credit.op_id, kind: 'inbound_ownership_verified',
      });
      if (proof === 'unavailable' || proof === 'conflicting') {
        expect(after).toMatchObject({
          state: 'review', reason: 'inbound_adjustment_identity_conflict', pending_inbound: before.pending_inbound,
        });
        expect(journal).toHaveLength(0);
        expect((await mapping().first('metadata')).metadata.syncToken).toBe(note.version);
      } else {
        expect(journal).toMatchObject([{ evidence: {
          inbound: unchangedVersion ? [dispute] :
            [dispute, expect.objectContaining({ deleted: false, version: corrected.version })],
          mapped: { kind: 'found', record: corrected },
        } }]);
        expect((await mapping().first('metadata')).metadata.syncToken).toBe(corrected.version);
        if (proof === 'verified' || unchangedVersion || proof === 'separate-standalone') {
          await f.run();
          expect(await f.state(credit)).toMatchObject({ state: 'synced', evidence: { differences: [] } });
        } else {
          expect(after).toMatchObject({
            state: 'review', reason: 'provider_observation_not_confirmed',
            pending_inbound: [expect.objectContaining({ deleted: true, version: corrected.version })],
          });
        }
      }
      expect(f.writes).toEqual(writes);
      const settled = proof !== 'unavailable' && proof !== 'conflicting';
      const openAfter = await service.countOpen(f.scope.targetRealm);
      const standaloneAfter = await inboundTask();
      expect(standaloneAfter.task_id).toBe(standalone.task_id);
      expect(standaloneAfter.status).toBe(settled && proof !== 'separate-standalone' ? 'completed' : 'pending');
      if (settled) expect(standaloneAfter.context_data).toMatchObject({
        resolution_evidence: [expect.objectContaining({ sameOwner: true, mapped: { kind: 'found', record: corrected } })],
        unresolved_observations: proof === 'separate-standalone' ?
          [expect.objectContaining({ remote: expect.objectContaining({ version: 'unrelated' }) })] : [],
      });
      expect(openAfter).toBe(proof === 'verified' || unchangedVersion ? 0 : settled ? 1 : 2);
      if (proof === 'separate-standalone') expect(await service.countOpen(otherRealm.targetRealm)).toBe(1);
      captureReconciliationEvidence({
        scenario: 'repaired same owner', proof, writesBefore: writes.length, writesAfter: f.writes.length,
        pendingBefore: before.pending_inbound.length, pendingAfter: after.pending_inbound.length,
        afterProof: after.reason, state: (await row()).state, openBefore, openAfter, standaloneStatus: standaloneAfter.status,
      });
    }, 60_000,
  );

  it('T025 clears a settled ownership replay only with fresh proof for both owners', async () => {
    const f = await reconciliationFixture('split');
    const cash = f.operations.find(op => op.operation === 'algapay_cash_correction')!;
    const credit = f.operations.find(op => op.operation === 'algapay_spendable_credit')!;
    await f.run();
    const note = f.remote.get(credit.algapay_effect_id!)!;
    const disputed = { entityType: note.entityType, externalId: note.remoteId, deleted: false,
      syncToken: note.version, adjustmentReference: cash.algapay_effect_id! };
    const corrected = { ...note, version: 'settled' };
    const correction = { ...disputed, syncToken: corrected.version, adjustmentReference: note.reference };
    expect(await filterAdjustmentEchoes(f.scope, [disputed])).toEqual([]);
    f.remote.set(note.reference, corrected);
    expect(await filterAdjustmentEchoes(f.scope, [correction])).toEqual([]);
    await f.run();
    const row = (op: AccountingSyncOperation) => f.rows().where({ op_id: op.op_id }).first();
    for (const op of [cash, credit]) expect(await row(op)).toMatchObject({ state: 'synced', pending_inbound: [] });

    await f.map('invoice', await drawReconciliationCredit(f), 'next-invoice');
    f.observedAmounts.get(credit.op_id)!.openReceivablesMinor['next-invoice'] = 50000;
    const snapshot = async () => ({
      invoice: await f.invoice(), payments: await f.payments(), credits: await f.credits(), commands: await f.cashCommands(),
      allocations: await db('credit_allocations').where({ tenant: f.tenant }).orderBy('allocation_id'),
    });
    const before = await snapshot();
    const writes = [...f.writes];
    const exceptions = new WorkflowTaskSyncExceptionService(db, f.tenant);
    expect(await filterAdjustmentEchoes(f.scope, [disputed])).toEqual([]);
    const disputedRows = await Promise.all([row(cash), row(credit)]);
    expect(await filterAdjustmentEchoes(f.scope, [correction])).toEqual([]);
    expect(await Promise.all([row(cash), row(credit)])).toEqual(disputedRows);
    for (const op of [cash, credit]) expect((await row(op)).pending_inbound).toMatchObject([{ reference: disputed.adjustmentReference }]);
    const lookup = vi.fn(f.provider.lookup);
    const repaired = { ...f.provider, lookup };
    for (const invalid of ['missing', 'unavailable', 'contradictory'] as const) {
      lookup.mockClear();
      await f.run(db, {
        ...repaired,
        lookup: async request => {
          const result = await lookup(request);
          if (request.binding.operationId !== cash.op_id || result.kind !== 'found') return result;
          if (invalid === 'missing') return { ...result.record, kind: 'absent' };
          if (invalid === 'unavailable') return { kind: 'unavailable' };
          return { kind: 'found', record: { ...result.record, remoteId: note.remoteId } };
        },
      });
      expect(lookup.mock.calls.map(([request]) => request.reference)
        .filter(reference => reference === note.reference || reference === disputed.adjustmentReference))
        .toEqual([note.reference, disputed.adjustmentReference]);
      expect(f.writes).toEqual(writes);
      for (const op of [cash, credit]) expect(await row(op)).toMatchObject({ state: 'review', pending_inbound: [{ version: note.version }] });
      expect(await exceptions.countOpen(f.scope.targetRealm)).toBe(2);
      expect(await snapshot()).toEqual(before);
    }

    lookup.mockClear();
    const worker = await createTestDbConnection({ databaseName, recreate: false, runSeeds: false });
    try {
      await Promise.all([f.run(worker, repaired), f.run(db, repaired)]);
    } finally {
      await worker.destroy();
    }
    expect(lookup.mock.calls.map(([request]) => request.reference)).toEqual(expect.arrayContaining([note.reference, disputed.adjustmentReference]));
    expect(f.writes.slice(writes.length)).toEqual([expect.any(String)]);
    const draw = f.remote.get(f.writes.at(-1)!)!;
    expect(draw.step).toBe('credit_application');
    expect(await f.ledger.findByAlgaId('algapay_credit_application', draw.effectId, f.scope.targetRealm))
      .toMatchObject({ external_entity_id: draw.remoteId });
    expect(await f.ledger.findByAlgaId('algapay_adjustment_effect', note.effectId, f.scope.targetRealm))
      .toMatchObject({ external_entity_id: note.remoteId, metadata: { syncToken: corrected.version } });
    for (const op of [cash, credit]) {
      expect(await row(op)).toMatchObject({ state: 'synced', pending_inbound: [] });
      expect(await db('algapay_accounting_evidence').where({ tenant: f.tenant, op_id: op.op_id,
        kind: 'inbound_ownership_verified' })).toHaveLength(2);
    }
    expect(await exceptions.countOpen(f.scope.targetRealm)).toBe(0);
    expect(await snapshot()).toEqual(before);
  }, 60_000);

  it.each([
    'verified', 'conflicting', 'mixed-reference', 'mixed-reference-before-mapping', 'mixed-reference-newer-dispute',
    'advanced-one-poll', 'advanced-two-polls', 'wrong-amount',
  ] as const)('T025 recovers an accepted cash note after an early %s echo', async echoKind => {
    const f = await reconciliationFixture('split', 'xero');
    const cash = f.operations.find(op => op.operation === 'algapay_cash_correction')!;
    await db('accounting_sync_operations').where({ tenant: f.tenant, op_id: cash.op_id })
      .update({ created_at: db.raw("clock_timestamp() - interval '1 minute'") });
    const cashRef = cash.algapay_effect_id!;
    const refundRef = `cash-note-refund:${cashRef}`;
    const snapshot = async () => ({
      invoice: await f.invoice(), payments: await f.payments(), credits: await f.credits(), commands: await f.cashCommands(),
      allocations: await db('credit_allocations').where({ tenant: f.tenant }).orderBy('allocation_id'),
    });
    const before = await snapshot();
    const worker = await createTestDbConnection({ databaseName, recreate: false, runSeeds: false });
    await expect(f.run(worker, {
      ...f.provider,
      write: async request => {
        await f.provider.write(request);
        await worker.destroy();
      },
    })).rejects.toThrow();
    const note = f.remote.get(cashRef)!;
    expect(f.writes).toEqual([cashRef]);
    expect(await f.ledger.findByAlgaId('algapay_adjustment_effect', cashRef, f.scope.targetRealm)).toBeUndefined();
    const advanced = echoKind.startsWith('advanced');
    const mixedReference = echoKind.startsWith('mixed-reference');
    const correctionBeforeMapping = mixedReference && echoKind !== 'mixed-reference';
    const releasesRefund = echoKind === 'verified' || advanced;
    const current = advanced ? { ...note, version: '2' }
      : correctionBeforeMapping ? { ...note, version: 'corrected' } : note;
    const echo = {
      entityType: note.entityType, externalId: echoKind === 'conflicting' ? 'conflicting-cash-note' : note.remoteId,
      deleted: false, syncToken: note.version, adjustmentReference: note.reference,
    } satisfies AccountingExternalChange;
    const wrongReference = { ...echo, adjustmentReference: refundRef };
    const correctedChange = { ...echo, syncToken: current.version };
    const inbound = echoKind === 'mixed-reference-newer-dispute'
      ? [echo, correctedChange, { ...wrongReference, syncToken: 'unresolved' }]
      : correctionBeforeMapping ? [echo, wrongReference, correctedChange]
        : mixedReference ? [echo, wrongReference] : [echo];
    const polledVersions = [note.version];
    if (advanced) {
      await updateAccountingSyncSettings(db, f.tenant, { autoSyncEnabled: true });
      const poll = async (change: AccountingExternalChange, fetchedAt: string) => {
        const adapter = {
          type: f.scope.adapterType, capabilities: () => ({ supportsChangePolling: true }),
          fetchChanges: async () => ({ changes: [change], fetchedAt, truncated: false }),
          adjustmentAccounting: async () => undefined,
        } as unknown as AccountingExportAdapter;
        const result = await runAccountingSyncCycle({ ...f.scope, adapter, force: true });
        expect(result).toMatchObject({ status: 'succeeded', stats: { paymentsApplied: 0, paymentsReversed: 0 } });
        expect(await db('accounting_sync_cycles').where({ tenant: f.tenant, cycle_id: result.cycleId }).first())
          .toMatchObject({ cursor_after: new Date(fetchedAt) });
      };
      await poll(echo, '2026-12-30T00:10:00.000Z');
      f.remote.set(cashRef, current);
      if (echoKind === 'advanced-two-polls') {
        await poll({ ...echo, syncToken: current.version }, '2026-12-30T00:20:00.000Z');
        polledVersions.push(current.version);
      }
    } else {
      if (correctionBeforeMapping) {
        expect(await filterAdjustmentEchoes(f.scope, inbound.slice(0, 2))).toEqual([]);
        f.remote.set(cashRef, current);
        expect(await filterAdjustmentEchoes(f.scope, inbound.slice(2))).toEqual([]);
        if (echoKind === 'mixed-reference-newer-dispute') {
          // Replay the older live observation after the new claim. Its first
          // arrival still preceded that dispute, even though it is now last.
          expect(await filterAdjustmentEchoes(f.scope, [correctedChange])).toEqual([]);
          inbound.splice(1, 1);
          inbound.push(correctedChange);
        }
        polledVersions.push(current.version);
        expect(await f.ledger.findByAlgaId('algapay_adjustment_effect', cashRef, f.scope.targetRealm)).toBeUndefined();
      } else {
        expect(await filterAdjustmentEchoes(f.scope, inbound)).toEqual([]);
      }
    }
    const cashRow = () => f.rows().where({ op_id: cash.op_id }).first();
    expect(await cashRow()).toMatchObject({ state: 'review', pending_inbound: [...inbound.map(change => ({ id: change.externalId })),
      ...(advanced && polledVersions.length === 2 ? [{ id: note.remoteId, version: current.version }] : [])] });
    await f.rows().update({ lease_until: db.raw("clock_timestamp() - interval '1 second'") });

    let correctedAmount = false;
    const beforeRefund: unknown[] = [];
    const provider: AdjustmentAccountingProvider = {
      ...f.provider,
      observe: async request => {
        if (request.binding.operationId === cash.op_id && request.steps.length === 1) {
          return {
            binding: request.binding, sourceIds: request.sourceIds, records: [current],
            economics: { ...f.observedAmounts.get(cash.op_id)!, cashMovementMinor: 0, remainingCreditMinor: 10000,
              ...(echoKind === 'wrong-amount' && !correctedAmount ? { effectMinor: 9999 } : {}) },
          };
        }
        return f.provider.observe(request);
      },
      write: async request => {
        if (request.step === 'cash_note_refund') {
          beforeRefund.push({
            mapping: await f.ledger.findByAlgaId('algapay_adjustment_effect', cashRef, f.scope.targetRealm),
            row: await cashRow(),
            verifiedEcho: await db('algapay_accounting_evidence').where({
              tenant: f.tenant, op_id: cash.op_id, kind: 'inbound_identity_verified',
            }).first('evidence'),
          });
        }
        await f.provider.write(request);
      },
    };
    f.setUnavailable(!correctionBeforeMapping);
    const restarted = await createTestDbConnection({ databaseName, recreate: false, runSeeds: false });
    try {
      await Promise.all([f.run(restarted, provider), f.run(db, provider)]);
    } finally {
      await restarted.destroy();
    }
    expect(f.writes.filter(ref => ref === cashRef)).toHaveLength(1);
    expect(await f.ledger.findByAlgaId('algapay_adjustment_effect', cashRef, f.scope.targetRealm))
      .toMatchObject({ external_entity_id: note.remoteId, metadata: { syncToken: current.version } });
    expect(await snapshot()).toEqual(before);
    const totalPaid = before.payments.reduce((total, row) => total + Number(row.amount), 0);
    expect(totalPaid).toBe(40000);
    expect(computeBalanceDue({ totalPaid, totalAmount: Number(before.invoice.total_amount),
      creditApplied: Number(before.invoice.credit_applied) })).toBe(0);
    expect(before.commands).toHaveLength(1);
    expect(before.payments).toHaveLength(2);
    expect(before.credits).toHaveLength(2);
    expect(before.allocations).toHaveLength(1);
    expect(before.credits.map(row => Number(row.remaining_amount)).sort((a, b) => a - b)).toEqual([1234, 5000]);

    if (!releasesRefund) {
      expect(beforeRefund).toEqual([]);
      expect(f.writes).not.toContain(refundRef);
      expect(f.remote.has(refundRef)).toBe(false);
      expect(await cashRow()).toMatchObject({ state: 'review',
        reason: mixedReference ? 'inbound_adjustment_identity_conflict' : 'unverified_inbound_blocks_accounting_write',
        pending_inbound: mixedReference ? inbound.map(change => ({
          id: change.externalId, reference: change.adjustmentReference, version: change.syncToken,
          ...(change.adjustmentReference === refundRef ? { ownershipConflict: {
            mappedClaims: [{ operationId: cash.op_id, step: 'correction', reference: cashRef }],
            referenceClaim: { operationId: cash.op_id, step: 'cash_note_refund', reference: refundRef },
          } } : {}),
        })) : [{ id: echo.externalId, reference: cashRef }],
      });
    } else {
      expect(beforeRefund).toMatchObject([{
        mapping: { external_entity_id: note.remoteId, metadata: { organisationId: note.binding.organisationId,
          adjustmentReference: cashRef, syncToken: current.version } },
        row: { state: 'syncing', pending_inbound: [] },
        verifiedEcho: { evidence: { inbound: polledVersions.map(version => ({ id: note.remoteId, reference: cashRef, version })), records: [current] } },
      }]);
      expect(f.writes.filter(ref => ref === refundRef)).toHaveLength(1);
      expect(f.remote.get(refundRef)).toMatchObject({ step: 'cash_note_refund', entityType: 'Payment' });
      expect(await f.state(cash)).toMatchObject({ state: 'review', reason: 'provider_evidence_unavailable_or_conflicting' });
    }
    f.setUnavailable(false);
    const writes = [...f.writes];
    if (echoKind !== 'mixed-reference-before-mapping') await f.run(db, provider);
    expect(f.writes).toEqual(writes);
    expect(await snapshot()).toEqual(before);
    if (releasesRefund) {
      expect(await f.state(cash)).toMatchObject({ state: 'synced', evidence: { differences: [],
        observed: { records: expect.arrayContaining([current, expect.objectContaining({ reference: refundRef })]) },
        expected: { economics: { cashMovementMinor: -10000, taxReductionMinor: 1001, revenueReductionMinor: 8999,
          remainingCreditMinor: 0, openReceivablesMinor: { 'original-invoice': 0 } } } } });
    } else {
      expect(await cashRow()).toMatchObject({ state: 'review',
        pending_inbound: expect.arrayContaining([expect.objectContaining({ id: echo.externalId })]) });
    }
    expect(await db('algapay_accounting_evidence').where({ tenant: f.tenant, op_id: cash.op_id, kind: 'inbound_review' }))
      .toEqual(expect.arrayContaining(polledVersions.map(version => expect.objectContaining({
        evidence: expect.objectContaining({ remote: expect.objectContaining({ version }) }),
      }))));
    const exceptions = new WorkflowTaskSyncExceptionService(db, f.tenant);
    expect(await exceptions.countOpen(f.scope.targetRealm)).toBe(releasesRefund ? 0 : 1);
    expect(await f.ledger.findByAlgaId('algapay_cash_note_refund', cashRef, f.scope.targetRealm))
      .toEqual(releasesRefund ? expect.objectContaining({ external_entity_id: f.remote.get(refundRef)!.remoteId }) : undefined);
    if (echoKind === 'mixed-reference-newer-dispute') {
      expect(await cashRow()).toMatchObject({ state: 'review', pending_inbound: expect.arrayContaining([
        expect.objectContaining({ reference: refundRef, version: 'unresolved' }),
      ]) });
      expect(await db('algapay_accounting_evidence').where({ tenant: f.tenant, op_id: cash.op_id,
        kind: 'inbound_ownership_verified' })).toEqual([]);
      return;
    }
    if (mixedReference || echoKind === 'wrong-amount') {
      const corrected = correctionBeforeMapping ? current : { ...note, version: 'corrected' };
      const change = { ...echo, syncToken: corrected.version };
      if (echoKind === 'wrong-amount') {
        const differences = [{ field: 'effectMinor', expected: 10000, observed: 9999, deltaMinor: '-1' }];
        expect(await cashRow()).toMatchObject({ evidence: { differences } });
        expect(await db('workflow_tasks').where({ tenant: f.tenant, status: 'pending' })
          .whereRaw("context_data->>'entity_id' = ?", [cash.op_id])).toMatchObject([{
          context_data: { ownerAction: 'verify_provider_effect', verification: { differences } },
        }]);
      }
      if (echoKind === 'mixed-reference') {
        // The attested claim is now classified directly against a mapped step.
        expect(await filterAdjustmentEchoes(f.scope, [wrongReference])).toEqual([]);
      }
      if (!correctionBeforeMapping) {
        f.remote.set(cashRef, corrected);
        expect(await filterAdjustmentEchoes(f.scope, [change])).toEqual([]);
      }
      correctedAmount = true;
      const lookup = vi.fn(f.provider.lookup);
      let finalComparisonAvailable = !correctionBeforeMapping;
      const repaired: AdjustmentAccountingProvider = {
        ...provider, lookup,
        observe: async request => {
          if (!finalComparisonAvailable && request.binding.operationId === cash.op_id && request.steps.length > 1) return;
          const observed = await provider.observe(request);
          return request.binding.operationId === cash.op_id && request.steps.length === 1 && observed
            ? { ...observed, records: [corrected] } : observed;
        },
      };
      if (mixedReference) {
        const invalidProofs = ['unavailable', 'contradictory', 'wrong-link', 'wrong-amount'];
        if (correctionBeforeMapping) invalidProofs.push('refund-already-found');
        for (const invalid of invalidProofs) {
          await f.run(db, {
            ...repaired,
            lookup: async request => {
              if (request.reference === refundRef && invalid === 'unavailable') return { kind: 'unavailable' };
              if (request.reference === refundRef && invalid === 'refund-already-found') {
                return { kind: 'found', record: f.recordFor(request) };
              }
              if (request.reference === refundRef && invalid === 'contradictory') {
                return { kind: 'found', record: { ...f.recordFor(request), remoteId: note.remoteId, entityType: note.entityType } };
              }
              return lookup(request);
            },
            observe: async request => {
              const evidence = await repaired.observe(request);
              if (!evidence || request.binding.operationId !== cash.op_id) return evidence;
              if (invalid === 'wrong-link') return { ...evidence, sourceIds: { ...evidence.sourceIds, invoice: 'other-invoice' } };
              if (invalid === 'wrong-amount') return { ...evidence, economics: { ...evidence.economics, effectMinor: 9999 } };
              return evidence;
            },
          });
          expect(await cashRow()).toMatchObject({ state: 'review', pending_inbound: expect.arrayContaining([
            expect.objectContaining({ reference: refundRef }),
          ]) });
          expect(await exceptions.countOpen(f.scope.targetRealm)).toBe(1);
          expect(f.writes).not.toContain(refundRef);
          expect(await snapshot()).toEqual(before);
        }
      }
      lookup.mockClear();
      const repair = await createTestDbConnection({ databaseName, recreate: false, runSeeds: false });
      try {
        await Promise.all([f.run(repair, repaired), f.run(db, repaired)]);
      } finally {
        await repair.destroy();
      }
      expect(lookup.mock.calls.map(([request]) => request.reference)).toContain(refundRef);
      if (mixedReference) {
        expect(lookup.mock.calls.map(([request]) => request.reference)).toContain(cashRef);
        expect(await db('algapay_accounting_evidence').where({ tenant: f.tenant, op_id: cash.op_id,
          kind: 'inbound_ownership_verified' })).toMatchObject([{ evidence: {
          inbound: expect.arrayContaining([expect.objectContaining({ reference: refundRef })]),
          mapped: { kind: 'found', record: corrected }, reference: { kind: 'absent' },
        } }]);
      }
      // The 'refund-already-found' proof above sighted a refund under this
      // reference. Its later absence is a possible deletion, not a first write.
      const refundWrites = correctionBeforeMapping ? 0 : 1;
      expect(f.writes.filter(ref => ref === refundRef)).toHaveLength(refundWrites);
      if (correctionBeforeMapping) {
        expect(await cashRow()).toMatchObject({ state: 'review', reason: 'accepted_remote_record_missing' });
        expect(await exceptions.countOpen(f.scope.targetRealm)).toBe(1);
        f.remote.set(refundRef, f.recordFor({
          ...note, step: 'cash_note_refund', reference: refundRef, source: {}, prerequisiteIds: {},
        }));
        await f.run(db, repaired);
        expect(await cashRow()).toMatchObject({ state: 'review', reason: 'provider_evidence_unavailable_or_conflicting' });
        expect(await exceptions.countOpen(f.scope.targetRealm)).toBe(1);
        finalComparisonAvailable = true;
        await f.run(db, repaired);
        expect(f.writes.filter(ref => ref === refundRef)).toHaveLength(refundWrites);
      }
      expect(await cashRow()).toMatchObject({ state: 'synced', pending_inbound: [], evidence: { differences: [] } });
      expect(await exceptions.countOpen(f.scope.targetRealm)).toBe(0);
      expect(await f.ledger.findByAlgaId('algapay_cash_note_refund', cashRef, f.scope.targetRealm))
        .toMatchObject({ external_entity_id: f.remote.get(refundRef)!.remoteId });
      expect(await snapshot()).toEqual(before);
    }
    captureReconciliationEvidence({
      scenario: 'early cash note echo', echoKind, cashNoteWrites: f.writes.filter(ref => ref === cashRef).length,
      cashRefundWrites: f.writes.filter(ref => ref === refundRef).length, beforeRecoveryWrites: 1,
      afterRecoveryWrites: f.writes.length, finalState: (await cashRow()).state,
      cashRetainedMinor: totalPaid, originalDueMinor: 0, futureCreditMinor: 5000, localPostingUnchanged: true,
    });
  }, 60_000);

  it.each([
    'accepted draw', 'unmapped cash note', 'restored cash note',
    'cash note corrected before recovery', 'newer dispute during cash note recovery',
  ] as const)(
    'T025 reconciles disputed ownership before a dependent write (%s)', async scenario => {
      const draw = scenario === 'accepted draw';
      const newerDispute = scenario === 'newer dispute during cash note recovery';
      const earlyCorrection = newerDispute || scenario === 'cash note corrected before recovery';
      const unmapped = earlyCorrection || scenario === 'unmapped cash note';
      const f = await reconciliationFixture('split', draw ? 'qbo' : 'xero');
      const cash = f.operations.find(op => op.operation === 'algapay_cash_correction')!;
      const credit = f.operations.find(op => op.operation === 'algapay_spendable_credit')!;
      const mapped = draw ? credit : cash;
      const other = draw ? cash : credit;
      const noteRef = mapped.algapay_effect_id!;
      const otherRef = other.algapay_effect_id!;
      const refundRef = `cash-note-refund:${noteRef}`;
      const row = (op: AccountingSyncOperation) => f.rows().where({ op_id: op.op_id }).first();
      const mapping = (type: string, id: string) => f.ledger.findByAlgaId(type, id, f.scope.targetRealm);
      const snapshot = async () => ({
        invoice: await f.invoice(), payments: await f.payments(), credits: await f.credits(), commands: await f.cashCommands(),
        allocations: await db('credit_allocations').where({ tenant: f.tenant }).orderBy('allocation_id'),
        effects: await db('algapay_adjustment_effects').where({ tenant: f.tenant }).orderBy('effect_id'),
      });
      const crashAfterWrite = async () => {
        const worker = await createTestDbConnection({ databaseName, recreate: false, runSeeds: false });
        try {
          await expect(f.run(worker, {
            ...f.provider,
            write: async (request, evidence) => {
              await f.provider.write(request, evidence);
              await worker.destroy();
            },
          })).rejects.toThrow();
        } finally {
          await worker.destroy();
        }
        await f.rows().update({ lease_until: db.raw("clock_timestamp() - interval '1 second'") });
      };

      let first: string | undefined;
      let outstanding = refundRef;
      if (unmapped) {
        await db('accounting_sync_operations').where({ tenant: f.tenant, op_id: cash.op_id })
          .update({ created_at: db.raw("clock_timestamp() - interval '1 minute'") });
        await crashAfterWrite();
        expect(f.writes).toEqual([noteRef]);
        expect(await mapping('algapay_adjustment_effect', noteRef)).toBeUndefined();
      } else {
        await f.run(db, { ...f.provider, supportsStep: step => step !== 'cash_note_refund' });
      }
      if (draw) {
        const target = await drawReconciliationCredit(f, 2000);
        await f.map('invoice', target, 'next-invoice');
        f.observedAmounts.get(credit.op_id)!.openReceivablesMinor['next-invoice'] = 50000;
        await crashAfterWrite();
        first = f.writes.at(-1)!;
        expect(await mapping('algapay_credit_application', first)).toBeUndefined();
        await runWithTenant(f.tenant, () =>
          applyCreditToInvoiceInternal(f.tenant, f.user, f.clientId, target, 3000));
        const ledger = await snapshot();
        outstanding = ledger.effects.find(effect => effect.effect_kind === 'credit_application' && effect.effect_id !== first)!.effect_id;
      }

      const before = await snapshot();
      const note = f.remote.get(noteRef)!;
      const disputed = {
        entityType: note.entityType, externalId: note.remoteId, adjustmentReference: otherRef,
        deleted: scenario === 'restored cash note', syncToken: scenario === 'restored cash note' ? '2' : note.version,
      } satisfies AccountingExternalChange;
      const corrected = { ...note, version: '3' };
      const correction = { ...disputed, deleted: false, syncToken: corrected.version, adjustmentReference: noteRef };
      const newer = { ...disputed, syncToken: '4' };
      expect(await filterAdjustmentEchoes(f.scope, [disputed])).toEqual([]);
      const initialWrites = [...f.writes];
      if (unmapped) {
        if (earlyCorrection) f.remote.set(noteRef, corrected);
        let receivedNewer = false;
        // Keep the other reference unprovable and do not poll the conflict again.
        await f.run(db, {
          ...f.provider, lookup: async request => {
            if (request.reference === otherRef) return { kind: 'unavailable' };
            const result = await f.provider.lookup(request);
            if (newerDispute && !receivedNewer && request.reference === noteRef && result.kind === 'found') {
              receivedNewer = true;
              expect(await filterAdjustmentEchoes(f.scope, [newer])).toEqual([]);
            }
            return result;
          },
        });
        expect(await mapping('algapay_adjustment_effect', noteRef)).toMatchObject({
          external_entity_id: note.remoteId, metadata: { syncToken: earlyCorrection ? corrected.version : note.version },
        });
        if (earlyCorrection) {
          expect(await db('algapay_accounting_evidence').where({
            tenant: f.tenant, op_id: mapped.op_id, kind: 'remote_record_verified',
          })).toMatchObject([{ evidence: { ...corrected, recoveryLookupStartedAt: expect.any(String) } }]);
        }
        expect(f.writes).toEqual(initialWrites);
        for (const op of [mapped, other]) {
          expect(await row(op)).toMatchObject({ state: 'review', pending_inbound: [
            { id: note.remoteId, reference: otherRef, version: disputed.syncToken },
            ...(newerDispute ? [{ id: note.remoteId, reference: otherRef, version: newer.syncToken }] : []),
          ] });
        }
        // Independently accepted spendable note, without a local mapping.
        f.remote.set(otherRef, {
          ...note, binding: { ...note.binding, operationId: other.op_id, sourceEffectId: otherRef },
          reference: otherRef, effectId: otherRef, remoteId: `remote-${otherRef}`,
        });
      }
      f.remote.set(noteRef, corrected);
      expect(await filterAdjustmentEchoes(f.scope, [correction])).toEqual([]);

      const lookup = vi.fn(f.provider.lookup);
      const exceptions = new WorkflowTaskSyncExceptionService(db, f.tenant);
      const provider: AdjustmentAccountingProvider = {
        ...f.provider, lookup,
        observe: async request => {
          const observed = await f.provider.observe(request);
          if (!observed || draw || request.binding.operationId !== mapped.op_id ||
            request.steps.some(step => step.step === 'cash_note_refund')) return observed;
          return { ...observed, economics: { ...observed.economics, cashMovementMinor: 0, remainingCreditMinor: 10000 } };
        },
      };
      const controls = ['outstanding unavailable', 'unverified absence', 'independent owner unavailable', 'contradictory owner',
        'incorrect link', 'incorrect amount', ...(disputed.deleted ? ['missing', 'deleted', 'deleted version', 'prior live version'] : [])];
      for (const invalid of controls) {
        const incomplete: AdjustmentAccountingProvider = {
          ...provider,
          lookup: async request => {
            if ((invalid === 'outstanding unavailable' && request.reference === outstanding) ||
              (invalid === 'independent owner unavailable' && request.reference === otherRef) ||
              (invalid === 'deleted' && request.reference === noteRef)) return { kind: 'unavailable' };
            if (invalid === 'missing' && request.reference === noteRef) return { kind: 'absent', ...request };
            if (invalid === 'unverified absence' && request.reference === outstanding) {
              return { kind: 'absent', ...request, reference: 'different-step' };
            }
            const result = await lookup(request);
            if (result.kind === 'found' && request.reference === noteRef) {
              if (invalid === 'deleted version' || invalid === 'prior live version') {
                return { kind: 'found', record: { ...result.record, version: invalid === 'deleted version' ? disputed.syncToken! : note.version } };
              }
              if (invalid === 'contradictory owner') return { kind: 'found', record: { ...result.record, reference: otherRef } };
            }
            return result;
          },
          observe: async request => {
            const result = await provider.observe(request);
            if (!result || request.binding.operationId !== mapped.op_id) return result;
            if (invalid === 'incorrect link') return { ...result, sourceIds: { ...result.sourceIds, invoice: 'other-invoice' } };
            if (invalid === 'incorrect amount') return { ...result, economics: { ...result.economics, effectMinor: 1 } };
            return result;
          },
        };
        await f.run(db, incomplete);
        for (const op of [mapped, other]) expect(await row(op)).toMatchObject({ state: 'review',
          pending_inbound: expect.arrayContaining([expect.objectContaining({ reference: otherRef, deleted: disputed.deleted })]),
        });
        const correctionObservation = expect.objectContaining({ reference: noteRef, version: corrected.version, deleted: false });
        expect((await row(mapped)).pending_inbound).toEqual(earlyCorrection
          ? expect.not.arrayContaining([correctionObservation])
          : expect.arrayContaining([correctionObservation]));
        expect(await exceptions.countOpen(f.scope.targetRealm)).toBe(2);
        expect(f.writes).toEqual(initialWrites);
        expect(await snapshot()).toEqual(before);
      }
      if (first) {
        expect(await mapping('algapay_credit_application', first)).toMatchObject({ external_entity_id: f.remote.get(first)!.remoteId });
        expect(f.lookups.filter(ref => ref === first)).toHaveLength(2); // Initial absence and read-only recovery.
      }

      await f.grantRecovery();
      const [permission] = await db('permissions').insert({
        tenant: f.tenant, resource: 'accounting_integrations', action: 'remote_mutate', msp: true,
      }).returning('permission_id');
      await db('role_permissions').insert({ tenant: f.tenant, role_id: f.roleId, permission_id: permission.permission_id });
      const manualObserve = vi.fn(provider.observe);
      const registry = vi.spyOn(AccountingAdapterRegistry, 'createDefault').mockResolvedValue({
        get: () => ({ adjustmentAccounting: async () => ({ ...provider, observe: manualObserve }) }),
      } as unknown as AccountingAdapterRegistry);
      try {
        for (const op of [mapped, other]) {
          const revision = (await row(op)).revision;
          expect(await runWithApiKeyUser(f.user, () => manuallyReconcileAlgaPayAccountingAction({
            operationId: op.op_id, revision,
            reason: 'Finance reviewed the provider note', reference: f.remote.get(op.algapay_effect_id!)!.remoteId,
          }))).toEqual({ status: 'rejected' });
        }
        expect(manualObserve).not.toHaveBeenCalled();
      } finally {
        registry.mockRestore();
      }

      lookup.mockClear();
      let overlappingReads = 0;
      let releaseReads!: () => void;
      const bothReading = new Promise<void>(resolve => { releaseReads = resolve; });
      const concurrentProvider: AdjustmentAccountingProvider = {
        ...provider,
        lookup: async request => {
          if (request.reference === noteRef && overlappingReads < 2) {
            if (++overlappingReads === 2) releaseReads();
            await bothReading;
          }
          return lookup(request);
        },
        write: async (request, evidence) => {
          expect(request.reference).toBe(outstanding);
          expect(await row(mapped)).toMatchObject({ state: 'syncing', pending_inbound: [] });
          expect(await row(other)).toMatchObject({ pending_inbound: [] });
          expect(await snapshot()).toEqual(before);
          await f.provider.write(request, evidence);
        },
      };
      const restarted = await createTestDbConnection({ databaseName, recreate: false, runSeeds: false });
      try {
        await Promise.all([f.run(restarted, concurrentProvider), f.run(db, concurrentProvider)]);
      } finally {
        await restarted.destroy();
      }
      expect(overlappingReads).toBe(2);
      if (newerDispute) {
        expect(await filterAdjustmentEchoes(f.scope, [correction])).toEqual([]);
        await f.run(db, provider);
        for (const op of [mapped, other]) {
          expect(await row(op)).toMatchObject({ state: 'review', pending_inbound: [
            { id: note.remoteId, reference: otherRef, version: newer.syncToken },
          ] });
        }
        expect(await exceptions.countOpen(f.scope.targetRealm)).toBe(2);
        expect(f.writes).toEqual(initialWrites);
        expect(await mapping('algapay_cash_note_refund', noteRef)).toBeUndefined();
        expect(await snapshot()).toEqual(before);
        return;
      }
      expect(f.writes).toEqual([...initialWrites, outstanding]);
      const calls = lookup.mock.calls.map(([request]) => request.reference);
      expect(calls).toEqual(expect.arrayContaining([noteRef, otherRef, outstanding]));
      expect(calls.filter(ref => ref === outstanding).length).toBeGreaterThanOrEqual(2);
      if (first) expect(f.writes.filter(ref => ref === first)).toHaveLength(1);
      expect(await mapping(draw ? 'algapay_credit_application' : 'algapay_cash_note_refund', draw ? outstanding : noteRef))
        .toMatchObject({ external_entity_id: f.remote.get(outstanding)!.remoteId });
      const proof = await db('algapay_accounting_evidence').where({
        tenant: f.tenant, op_id: mapped.op_id, kind: 'inbound_ownership_verified',
      });
      expect(proof).toMatchObject([{ evidence: { inbound: expect.arrayContaining([
        expect.objectContaining({ reference: otherRef, deleted: disputed.deleted, version: disputed.syncToken }),
      ]) } }]);
      expect(proof[0].evidence.outstandingAbsence).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: 'absent', reference: outstanding }),
      ]));
      if (first) expect(proof[0].evidence.mappedVerification).toMatchObject({
        differences: [],
        observed: {
          records: expect.arrayContaining([f.remote.get(first)]),
          economics: { remainingCreditMinor: 3000, openReceivablesMinor: { 'next-invoice': 48000 } },
        },
      });
      const history = await db('algapay_accounting_evidence').where({ tenant: f.tenant, kind: 'inbound_review' });
      const observations = history.map(entry => entry.evidence.remote);
      expect(observations).toEqual(expect.arrayContaining([
        expect.objectContaining({ version: disputed.syncToken, deleted: disputed.deleted, reference: otherRef }),
      ]));
      const correctEcho = expect.objectContaining({ version: corrected.version, deleted: false, reference: noteRef });
      expect(observations).toEqual(earlyCorrection ? expect.not.arrayContaining([correctEcho]) : expect.arrayContaining([correctEcho]));

      expect(await filterAdjustmentEchoes(f.scope, [disputed, correction, correction])).toEqual([]);
      await Promise.all([f.run(db, provider), f.run(db, provider)]);
      await f.run(db, provider);
      for (const op of [mapped, other]) expect(await row(op)).toMatchObject({ state: 'synced', pending_inbound: [], evidence: { differences: [] } });
      expect(await exceptions.countOpen(f.scope.targetRealm)).toBe(0);
      expect(f.writes).toEqual([...initialWrites, outstanding]);
      expect(await snapshot()).toEqual(before);
      captureReconciliationEvidence({ scenario, controls, overlappingReads, concurrentLookups: calls.length,
        outstandingLookups: calls.filter(ref => ref === outstanding).length,
        firstDrawWrites: first ? f.writes.filter(ref => ref === first).length : undefined,
        dependentWrites: 1, localPostingUnchanged: true });
    }, 60_000);

  it('T025 retains a fresh unmapped deletion against the last verified live version', async () => {
    const f = await reconciliationFixture('split', 'xero');
    const cash = f.operations.find(op => op.operation === 'algapay_cash_correction')!;
    const ref = cash.algapay_effect_id!;
    const refund = `cash-note-refund:${ref}`;
    let allowRefund = false;
    const provider: AdjustmentAccountingProvider = {
      ...f.provider,
      write: async request => {
        if (!allowRefund && request.step === 'cash_note_refund') throw new Error('Fixture declined refund before acceptance');
        await f.provider.write(request);
      },
      observe: async request => {
        const evidence = await f.provider.observe(request);
        return evidence && request.binding.operationId === cash.op_id && request.steps.length === 1
          ? { ...evidence, economics: { ...evidence.economics, cashMovementMinor: 0, remainingCreditMinor: 10000 } }
          : evidence;
      },
    };
    await f.run(db, provider);
    const note = f.remote.get(ref)!;
    const change = { entityType: note.entityType, externalId: note.remoteId };
    f.remote.set(ref, { ...note, version: 'v3' });
    await filterAdjustmentEchoes(f.scope, [{ ...change, deleted: false, syncToken: 'v3' }]);
    await f.run(db, provider);
    const row = () => f.rows().where({ op_id: cash.op_id }).first();
    const mapping = db('tenant_external_entity_mappings').where({
      tenant: f.tenant, alga_entity_type: 'algapay_adjustment_effect', alga_entity_id: ref,
    });
    const saved = await mapping.clone().first();
    expect(saved.metadata.syncToken).toBe('v3');
    const postings = await reconciliationPostingSnapshot(f.tenant);
    const initialWrites = [...f.writes];
    await mapping.delete();
    const deletion = { ...change, deleted: true, syncToken: 'fresh-deletion' };
    await filterAdjustmentEchoes(f.scope, [deletion]);
    await db('tenant_external_entity_mappings').insert(saved);
    allowRefund = true;
    await concurrentlyRepair(f, provider);
    expect(f.writes).toEqual(initialWrites);
    expect(await row()).toMatchObject({ state: 'review', pending_inbound: [
      { version: 'fresh-deletion', previouslyVerifiedVersion: 'v3' },
    ] });
    f.remote.set(ref, { ...note, version: 'live-after-deletion' });
    await concurrentlyRepair(f, provider);
    expect(await row()).toMatchObject({ state: 'synced', pending_inbound: [] });
    await filterAdjustmentEchoes(f.scope, [deletion]);
    await concurrentlyRepair(f, provider);
    expect(await row()).toMatchObject({ state: 'synced', pending_inbound: [] });
    expect(f.writes).toEqual([...initialWrites, refund]);
    expect(await new WorkflowTaskSyncExceptionService(db, f.tenant).countOpen(f.scope.targetRealm)).toBe(0);
    expect(await reconciliationPostingSnapshot(f.tenant)).toEqual(postings);
    captureReconciliationEvidence({ scenario: 'fresh unmapped deletion', baseline: 'v3', dependentWrites: 1, replayCleared: true });
  }, 60_000);

  it('T025 verifies deletion and restoration of a mapped note before writing its refund and on deletion replay', async () => {
    const f = await reconciliationFixture('split', 'xero');
    const cash = f.operations.find(op => op.operation === 'algapay_cash_correction')!;
    const cashRef = cash.algapay_effect_id!;
    const refundRef = `cash-note-refund:${cashRef}`;
    await f.run(db, { ...f.provider, supportsStep: step => step !== 'cash_note_refund' });
    const note = f.remote.get(cashRef)!;
    const row = () => f.rows().where({ op_id: cash.op_id }).first();
    const mapping = () => f.ledger.findByAlgaId('algapay_adjustment_effect', cashRef, f.scope.targetRealm);
    const restored = { ...note, version: '3' };
    const change = { entityType: note.entityType, externalId: note.remoteId, adjustmentReference: cashRef };
    const exceptions = new WorkflowTaskSyncExceptionService(db, f.tenant);
    const snapshot = async () => ({
      invoice: await f.invoice(), payments: await f.payments(), credits: await f.credits(), commands: await f.cashCommands(),
      allocations: await db('credit_allocations').where({ tenant: f.tenant }).orderBy('allocation_id'),
    });
    const before = await snapshot();
    const writes = [...f.writes];
    await updateAccountingSyncSettings(db, f.tenant, { autoSyncEnabled: true });
    const poll = async (event: AccountingExternalChange, fetchedAt: string, holdProof = false) => {
      const adapter = {
        type: f.scope.adapterType, capabilities: () => ({ supportsChangePolling: true }),
        fetchChanges: async () => ({ changes: [event], fetchedAt, truncated: false }),
        adjustmentAccounting: async () => ({
          ...f.provider, ...(holdProof ? { observe: async () => undefined } : {}), lookup: (request: AdjustmentAccountingStepRequest) =>
            request.reference === refundRef ? Promise.resolve({ kind: 'unavailable' as const }) : f.provider.lookup(request),
        }),
      } as unknown as AccountingExportAdapter;
      const result = await runAccountingSyncCycle({ ...f.scope, adapter, force: true });
      expect(result).toMatchObject({ status: 'succeeded', stats: { paymentsApplied: 0, paymentsReversed: 0 } });
      expect(await db('accounting_sync_cycles').where({ tenant: f.tenant, cycle_id: result.cycleId }).first())
        .toMatchObject({ cursor_after: new Date(fetchedAt) });
    };
    f.remote.delete(cashRef);
    await poll({ ...change, deleted: true, syncToken: '2' }, '2026-12-30T00:10:00.000Z');
    expect(await row()).toMatchObject({ state: 'review', pending_inbound: [{ deleted: true, version: '2' }] });
    f.remote.set(cashRef, restored);
    await poll({ ...change, deleted: false, syncToken: '3' }, '2026-12-30T00:20:00.000Z');
    const lookup = vi.fn(f.provider.lookup);
    const observe = vi.fn(f.provider.observe);
    let finalAvailable = false;
    let invalid: 'missing' | 'deleted-version' | 'changed-link' | 'amount' | undefined;
    const provider: AdjustmentAccountingProvider = {
      ...f.provider, lookup,
      observe: async request => {
        const evidence = await observe(request);
        if (request.binding.operationId !== cash.op_id || !evidence) return evidence;
        if (request.steps.length !== 1) return finalAvailable ? evidence : undefined;
        return { ...evidence,
          sourceIds: invalid === 'changed-link' ? { ...evidence.sourceIds, invoice: 'other-invoice' } : evidence.sourceIds,
          economics: { ...evidence.economics, cashMovementMinor: 0, remainingCreditMinor: 10000,
            effectMinor: invalid === 'amount' ? 9999 : 10000 } };
      },
    };
    for (invalid of ['missing', 'deleted-version', 'changed-link', 'amount'] as const) {
      if (invalid === 'missing') f.remote.delete(cashRef);
      else f.remote.set(cashRef, invalid === 'deleted-version' ? { ...restored, version: '2' } : restored);
      await f.run(db, provider);
      expect(await row()).toMatchObject({ state: 'review', pending_inbound: [
        { deleted: true, version: '2' }, { deleted: false, version: '3' },
      ] });
      expect(await mapping()).toMatchObject({ external_entity_id: note.remoteId, metadata: { syncToken: note.version } });
      expect(await exceptions.countOpen(f.scope.targetRealm)).toBe(1);
      expect(f.writes).toEqual(writes);
      expect(await snapshot()).toEqual(before);
    }
    invalid = undefined;
    lookup.mockClear();
    const worker = await createTestDbConnection({ databaseName, recreate: false, runSeeds: false });
    try {
      await Promise.all([f.run(worker, provider), f.run(db, provider)]);
    } finally {
      await worker.destroy();
    }
    expect(lookup.mock.calls.filter(([request]) => request.reference === refundRef)).toHaveLength(2);
    expect(f.writes).toEqual([...writes, refundRef]);
    expect(await row()).toMatchObject({
      state: 'review', reason: 'provider_evidence_unavailable_or_conflicting', pending_inbound: [],
    });
    expect(await exceptions.countOpen(f.scope.targetRealm)).toBe(1);
    finalAvailable = true;
    await f.run(db, provider);
    expect(f.writes).toEqual([...writes, refundRef]);
    expect(await row()).toMatchObject({ state: 'synced', pending_inbound: [], evidence: { differences: [] } });
    expect(await mapping()).toMatchObject({ external_entity_id: note.remoteId, metadata: { syncToken: '3' } });
    expect(await f.ledger.findByAlgaId('algapay_cash_note_refund', cashRef, f.scope.targetRealm))
      .toMatchObject({ external_entity_id: f.remote.get(refundRef)!.remoteId });
    expect(await db('algapay_accounting_evidence').where({ tenant: f.tenant, op_id: cash.op_id,
      kind: 'inbound_identity_verified' })).toMatchObject([{ evidence: { inbound: [
      { deleted: true, version: '2' }, { deleted: false, version: '3' },
    ] } }]);
    expect(await exceptions.countOpen(f.scope.targetRealm)).toBe(0);
    expect(await snapshot()).toEqual(before);

    // Overlapping polls replay the same deletion against the restored v3.
    const deletion = { ...change, deleted: true, syncToken: '2' };
    const restoration = { ...change, deleted: false, syncToken: '3' };
    const unrelated = { ...restoration, externalId: 'unrelated-note' };
    await Promise.all([
      poll(deletion, '2026-12-30T00:30:00.000Z', true),
      filterAdjustmentEchoes(f.scope, [deletion, restoration]),
    ]);
    for (const fault of ['missing', 'changed-link', 'amount'] as const) {
      await f.run(db, {
        ...provider, observe: async request => {
          const proof = await provider.observe(request);
          if (!proof || request.binding.operationId !== cash.op_id) return proof;
          if (fault === 'missing') return;
          return fault === 'changed-link'
            ? { ...proof, sourceIds: { ...proof.sourceIds, invoice: 'wrong-invoice' } }
            : { ...proof, economics: { ...proof.economics, cashMovementMinor: -9999 } };
        },
      });
      expect(await row()).toMatchObject({ state: 'review', pending_inbound: expect.arrayContaining([
        expect.objectContaining({ id: note.remoteId, deleted: true, version: '2' }),
      ]) });
    }
    await concurrentlyRepair(f, provider);
    expect(await row()).toMatchObject({ state: 'synced', pending_inbound: [] });
    expect(await exceptions.countOpen(f.scope.targetRealm)).toBe(0);
    expect(await db('algapay_accounting_evidence').where({ tenant: f.tenant, op_id: cash.op_id,
      kind: 'inbound_identity_verified' }).orderBy('created_at')).toMatchObject([
      {}, { evidence: { inbound: [{ deleted: true, version: '2', previouslyVerifiedVersion: '1' }] } },
    ]);
    await filterAdjustmentEchoes(f.scope, [deletion, unrelated]);
    const replayed = (await row()).pending_inbound;
    // A worker predating the repair may have already stamped v3 on the replay.
    await f.rows().where({ op_id: cash.op_id }).update({ pending_inbound: JSON.stringify(
      replayed.map((issue: { deleted: boolean }) => issue.deleted ? { ...issue, previouslyVerifiedVersion: '3' } : issue),
    ) });
    await concurrentlyRepair(f, provider);
    expect(await row()).toMatchObject({ state: 'review', pending_inbound: [{ id: unrelated.externalId }] });
    // The same live v3 is insufficient for a genuinely new deletion. The
    // arbitrary token deliberately carries no ordering information.
    await filterAdjustmentEchoes(f.scope, [{ ...deletion, syncToken: 'opaque-new-deletion' }]);
    await concurrentlyRepair(f, provider);
    expect(await row()).toMatchObject({ state: 'review', pending_inbound: expect.arrayContaining([
      expect.objectContaining({ id: note.remoteId, previouslyVerifiedVersion: '3', version: 'opaque-new-deletion' }),
      expect.objectContaining({ id: unrelated.externalId }),
    ]) });
    expect(f.writes).toEqual([...writes, refundRef]);
    expect(await snapshot()).toEqual(before);
  }, 60_000);

  async function reconciliationPostingSnapshot(tenant: string) {
    return {
      invoices: await db('invoices').where({ tenant }).orderBy('invoice_id'),
      payments: await db('invoice_payments').where({ tenant }).orderBy('payment_id'),
      credits: await db('credit_tracking').where({ tenant }).orderBy('credit_id'),
      commands: await db('algapay_command_outbox').where({ tenant }).orderBy('command_id'),
      transactions: await db('transactions').where({ tenant }).orderBy('transaction_id'),
      allocations: await db('credit_allocations').where({ tenant }).orderBy('allocation_id'),
      effects: await db('algapay_adjustment_effects').where({ tenant }).orderBy('effect_id'),
    };
  }

  async function concurrentlyRepair(f: Awaited<ReturnType<typeof reconciliationFixture>>, provider: AdjustmentAccountingProvider) {
    const worker = await createTestDbConnection({ databaseName, recreate: false, runSeeds: false });
    try {
      await Promise.all([f.run(worker, provider), f.run(db, provider)]);
    } finally {
      await worker.destroy();
    }
  }

  async function pollReconciliation(
    f: Awaited<ReturnType<typeof reconciliationFixture>>,
    changes: AccountingExternalChange[], provider = f.provider, scope = f.scope,
  ) {
    const adapter = {
      type: scope.adapterType, capabilities: () => ({ supportsChangePolling: true }),
      fetchChanges: async () => ({ changes, fetchedAt: host.clock.now().toISOString(), truncated: false }),
      adjustmentAccounting: async () => provider,
    } as unknown as AccountingExportAdapter;
    return runAccountingSyncCycle({ ...scope, adapter, force: true });
  }

  it('T025 holds an unreferenced accepted draw before step persistence and replays the poll', async () => {
    const f = await reconciliationFixture('split');
    const [, credit] = f.operations;
    await f.run();
    const target = await drawReconciliationCredit(f, 2000);
    await f.map('invoice', target, 'next-invoice');
    const { invoiceId: ordinary } = await createInvoice(f.tenant, { totalAmount: 50000 });
    await f.map('invoice', ordinary, 'ordinary-invoice');
    const economics = f.observedAmounts.get(credit.op_id)!;
    economics.openReceivablesMinor['next-invoice'] = 50000;
    const before = await reconciliationPostingSnapshot(f.tenant);
    const worker = await createTestDbConnection({ databaseName, recreate: false, runSeeds: false });
    let draw: AdjustmentAccountingStepRequest | undefined;
    await expect(f.run(worker, {
      ...f.provider,
      write: async (request, evidence) => {
        await f.provider.write(request, evidence);
        draw = request;
        await worker.destroy();
      },
    })).rejects.toThrow();
    expect(draw).toMatchObject({ step: 'credit_application', amountMinor: 2000 });
    const accepted = f.remote.get(draw!.reference)!;
    const savedStep = () => db('algapay_accounting_steps').where({ tenant: f.tenant, reference: accepted.reference }).first();
    const mapping = () => f.ledger.findByAlgaId('algapay_credit_application', accepted.effectId, f.scope.targetRealm);
    expect(await savedStep()).toBeUndefined();
    expect(await mapping()).toBeUndefined();
    expect(await db('algapay_accounting_evidence').where({
      tenant: f.tenant, op_id: credit.op_id, kind: 'write_started',
    }).whereRaw("evidence->>'reference' = ?", [accepted.reference])).toHaveLength(1);

    const payment = (externalId: string, externalInvoiceId: string): AccountingExternalChange => ({
      entityType: 'Payment', externalId, deleted: false, syncToken: '1',
      normalized: { reference: externalId, currency: 'USD', totalCents: 2000, isCreditApplication: false,
        allocations: [{ externalInvoiceId, amountCents: 2000 }] },
    });
    const changes = [payment(accepted.remoteId, 'next-invoice'), payment('ordinary-payment', 'ordinary-invoice')];
    await updateAccountingSyncSettings(db, f.tenant, { autoSyncEnabled: true });
    const unavailable = { ...f.provider, lookup: async () => ({ kind: 'unavailable' } as const) };
    const ambiguous = { ...f.provider, lookup: async () => ({ kind: 'ambiguous' } as const) };
    const mismatched = { ...f.provider, lookup: async () => ({
      kind: 'found' as const, record: { ...accepted, binding: { ...accepted.binding, organisationId: 'another-org' } },
    }) };
    const unverifiedLinks: AdjustmentAccountingProvider = { ...f.provider, observe: async request => {
      const evidence = await f.provider.observe(request);
      return evidence && { ...evidence, sourceIds: { ...evidence.sourceIds, invoice: 'another-source' } };
    } };
    for (const provider of [unavailable, ambiguous, mismatched, unverifiedLinks]) {
      const failed = await pollReconciliation(f, changes, provider);
      expect(failed).toMatchObject({ status: 'failed', stats: { paymentsApplied: 0 } });
      expect(await db('accounting_sync_cycles').where({ tenant: f.tenant, cycle_id: failed.cycleId }).first())
        .toMatchObject({ cursor_after: null });
      expect(await reconciliationPostingSnapshot(f.tenant)).toEqual(before);
    }

    // The accepted write is still leased, so this poll must recognize it
    // by provider readback while the completed step and mapping are absent.
    expect(await pollReconciliation(f, changes)).toMatchObject({ status: 'succeeded', stats: { paymentsApplied: 1 } });
    expect(await savedStep()).toBeUndefined();
    expect(await mapping()).toBeUndefined();
    await f.rows().update({ lease_until: db.raw("clock_timestamp() - interval '1 second'") });
    await concurrentlyRepair(f, f.provider);
    expect(await savedStep()).toMatchObject({ op_id: credit.op_id, remote_id: accepted.remoteId });
    expect(await mapping()).toMatchObject({ external_entity_id: accepted.remoteId });
    expect(await pollReconciliation(f, changes)).toMatchObject({ status: 'succeeded', stats: { paymentsApplied: 0 } });
    expect(f.writes.filter(ref => ref === accepted.reference)).toHaveLength(1);
    expect(await f.state(credit)).toMatchObject({
      state: 'synced', evidence: { observed: { economics: { openReceivablesMinor: { 'next-invoice': 48000 } } } },
    });
    const after = await reconciliationPostingSnapshot(f.tenant);
    expect(after.payments.filter(row => row.invoice_id === ordinary)).toMatchObject([{ reference_number: 'ordinary-payment' }]);
    expect({ ...after, invoices: after.invoices.filter(row => row.invoice_id !== ordinary),
      payments: after.payments.filter(row => row.invoice_id !== ordinary),
      transactions: after.transactions.filter(row => row.invoice_id !== ordinary) }).toEqual({
      ...before, invoices: before.invoices.filter(row => row.invoice_id !== ordinary),
    });
    const invoice = after.invoices.find(row => row.invoice_id === target)!;
    const due = computeBalanceDue({ totalAmount: Number(invoice.total_amount), creditApplied: Number(invoice.credit_applied),
      totalPaid: after.payments.filter(row => row.invoice_id === target).reduce((sum, row) => sum + Number(row.amount), 0),
    });
    expect(due).toBe(48000);
    captureReconciliationEvidence({ scenario: 'precommit draw replay', dueMinor: due,
      providerDraws: f.writes.filter(ref => ref === accepted.reference).length,
      allocationsBefore: before.allocations.length, allocationsAfter: after.allocations.length,
      ordinaryPayments: after.payments.filter(row => row.invoice_id === ordinary).length });
  }, 60_000);

  it.each([
    ...(['Payment', 'CreditMemo', 'Invoice', 'RefundReceipt'] as const).flatMap(entityType => [false, true].flatMap(deleted =>
      (['missing', 'orphaned'] as const).map(mappingState => ({ entityType, deleted, mappingState, retainUnrelated: false })))),
    { entityType: 'Payment', deleted: false, mappingState: 'orphaned', retainUnrelated: true } as const,
  ])(
    'T025 routes an unreferenced durable $entityType observation (deleted=$deleted, mapping=$mappingState, unrelated=$retainUnrelated)',
    async ({ entityType, deleted, mappingState, retainUnrelated }) => {
      const f = await reconciliationFixture('split');
      const [cash, credit] = f.operations;
      const owner = entityType === 'CreditMemo' ? credit : cash;
      const provider = {
        ...f.provider,
        write: async (...args: Parameters<typeof f.provider.write>) => {
          await f.provider.write(...args);
          const request = args[0];
          if (request.binding.operationId === owner.op_id) {
            f.remote.set(request.reference, { ...f.remote.get(request.reference)!, entityType });
          }
        },
      };
      await f.run(db, provider);
      const record = f.remote.get(owner.algapay_effect_id!)!;
      const mapping = () => db('tenant_external_entity_mappings').where({
        tenant: f.tenant, alga_entity_type: 'algapay_adjustment_effect', alga_entity_id: record.effectId,
      });
      const originalMapping = await mapping().first();
      expect(originalMapping).toBeDefined();
      const orphanId = randomUUID();
      if (mappingState === 'orphaned') expect(await mapping().update({ alga_entity_id: orphanId })).toBe(1);
      else expect(await mapping().delete()).toBe(1);
      expect(await db('algapay_accounting_steps').where({ tenant: f.tenant, op_id: owner.op_id }).first())
        .toMatchObject({ remote_id: record.remoteId, entity_type: entityType });
      const document = entityType === 'CreditMemo' || entityType === 'Invoice';
      const { invoiceId } = await createInvoice(f.tenant, { totalAmount: 50000 });
      await f.ledger.insert({
        algaEntityType: 'invoice', algaEntityId: invoiceId, externalEntityId: document ? record.remoteId : 'ordinary-invoice',
        targetRealm: f.scope.targetRealm, metadata: { exported_total: 500, doc_number: 'Ordinary', sync_token: '1' },
      });
      const genericMapping = () => f.ledger.findByAlgaId('invoice', invoiceId, f.scope.targetRealm);
      const genericBefore = await genericMapping();
      await updateAccountingSyncSettings(db, f.tenant, { autoSyncEnabled: true });
      const before = await reconciliationPostingSnapshot(f.tenant);
      const writes = [...f.writes];
      const change: AccountingExternalChange = { entityType, externalId: record.remoteId, deleted, syncToken: '2',
        payload: { TotalAmt: 400, DocNumber: 'Changed' },
        ...(entityType === 'Payment' ? { normalized: {
          reference: record.remoteId, currency: 'USD', totalCents: 2000, isCreditApplication: false,
          allocations: [{ externalInvoiceId: 'ordinary-invoice', amountCents: 2000 }],
        } } : {}),
      };
      if (deleted) f.remote.delete(record.reference);
      else f.remote.set(record.reference, { ...record, version: '2' });
      const pending = { id: record.remoteId, type: entityType, deleted, version: '2',
        previouslyVerifiedVersion: record.version, destination: { organisationId: f.scope.targetRealm } };
      for (let replay = 0; replay < 2; replay++) {
        expect(await pollReconciliation(f, [change], provider)).toMatchObject({
          status: 'succeeded', stats: { paymentsApplied: 0, refundReceiptsSeen: 0 },
        });
        expect(await f.rows().where({ op_id: owner.op_id }).first())
          .toMatchObject({ state: 'review', pending_inbound: [pending] });
      }
      const openCount = () => new WorkflowTaskSyncExceptionService(db, f.tenant).countOpen(f.scope.targetRealm);
      expect(await openCount()).toBe(mappingState === 'orphaned' ? 2 : 1);
      const orphanTask = () => db('workflow_tasks').where({ tenant: f.tenant })
        .whereRaw("context_data->>'entity_type' = ?", ['algapay_adjustment_inbound']);
      const row = () => f.rows().where({ op_id: owner.op_id }).first();
      if (mappingState === 'orphaned') {
        expect(await db('tenant_external_entity_mappings').where({ tenant: f.tenant, alga_entity_id: orphanId }).first())
          .toMatchObject({ external_entity_id: record.remoteId });
        expect(await orphanTask().where({ status: 'pending' })).toMatchObject([{ context_data: { reason: 'inbound_adjustment_orphaned_mapping',
            unresolved_observations: [{ remote: pending }] } }]);
      }
      expect(await mapping().first()).toBeUndefined();
      expect(await genericMapping()).toEqual(genericBefore);
      expect(f.writes).toEqual(writes);
      expect(await reconciliationPostingSnapshot(f.tenant)).toEqual(before);
      if (mappingState === 'orphaned') {
        const unrelated = { reference: randomUUID(), version: 'unrelated-revision' };
        if (retainUnrelated) await pollReconciliation(f, [{
          ...change, adjustmentReference: unrelated.reference, syncToken: unrelated.version,
        }], provider);
        const task = await orphanTask().first('task_id');
        expect(await db('tenant_external_entity_mappings').where({ tenant: f.tenant, alga_entity_id: orphanId })
          .update({ alga_entity_id: originalMapping.alga_entity_id })).toBe(1);

        if (deleted) {
          // Restoring the local mapping cannot by itself disprove a provider deletion.
          await concurrentlyRepair(f, provider);
          expect(await row()).toMatchObject({ state: 'review', pending_inbound: [pending] });
          expect(await orphanTask().first()).toMatchObject({ status: 'pending',
            context_data: { unresolved_observations: [{ remote: pending }] } });
          f.remote.set(record.reference, { ...record, version: '3' });
        }

        await concurrentlyRepair(f, provider);
        expect(await pollReconciliation(f, [change], provider)).toMatchObject({
          status: 'succeeded', stats: { paymentsApplied: 0, refundReceiptsSeen: 0 },
        });
        expect(await row()).toMatchObject({ state: 'synced', pending_inbound: [] });
        expect(await openCount()).toBe(retainUnrelated ? 1 : 0);
        expect(await orphanTask()).toMatchObject([{
          task_id: task.task_id, status: retainUnrelated ? 'pending' : 'completed',
          context_data: {
            unresolved_observations: retainUnrelated ? [{ remote: unrelated }] : [],
            resolution_evidence: [{
              differences: [], observed: { records: [{ remoteId: record.remoteId, version: deleted ? '3' : '2' }] },
              observations: [{ remote: pending }],
            }],
          },
        }]);
        expect(await genericMapping()).toEqual(genericBefore);
        expect(f.writes).toEqual(writes);
        expect(await reconciliationPostingSnapshot(f.tenant)).toEqual(before);
      }
      // The same external ID in another entity namespace remains generic.
      if (entityType !== 'RefundReceipt') expect(await pollReconciliation(f, [{ ...change, entityType: 'RefundReceipt' }], provider))
        .toMatchObject({ status: 'succeeded', stats: { refundReceiptsSeen: 1 } });
    }, 60_000,
  );

  it.each(['absent', 'unavailable', 'contradictory', 'wrong identity', 'previous restoration intent', 'unexpected application'] as const)(
    'T025 settles an issued note with an outstanding draw and restoration (%s)', async proof => {
      const f = await reconciliationFixture('split');
      const [cash, credit] = f.operations;
      await f.run();
      const note = f.remote.get(credit.algapay_effect_id!)!;
      const target = await drawReconciliationCredit(f, 2000);
      await f.map('invoice', target, 'next-invoice');
      await db.transaction(trx => reverseCreditApplicationsForInvoice(trx, f.tenant, target, null, 'fixture'));
      const economics = f.observedAmounts.get(credit.op_id)!;
      economics.openReceivablesMinor['next-invoice'] = 50000;
      const before = await reconciliationPostingSnapshot(f.tenant);
      const writes = [...f.writes];
      const change = { entityType: note.entityType, externalId: note.remoteId, deleted: false };
      expect(await filterAdjustmentEchoes(f.scope, [{
        ...change, syncToken: note.version, adjustmentReference: cash.algapay_effect_id!,
      }])).toEqual([]);
      const corrected = { ...note, version: 'corrected' };
      f.remote.set(note.reference, corrected);
      expect(await filterAdjustmentEchoes(f.scope, [{
        ...change, syncToken: corrected.version, adjustmentReference: note.reference,
      }])).toEqual([]);

      if (proof === 'unexpected application') {
        const { work } = await planAdjustmentDelivery(f.scope, false);
        const application = work.find(step => step.step === 'credit_application')!;
        f.remote.set(application.reference, f.recordFor({
          binding: note.binding, step: application.step, reference: application.reference, effectId: application.effectId,
          source: credit.payload!, prerequisiteIds: application.remoteIds!, amountMinor: application.amountMinor,
        }));
        economics.remainingCreditMinor -= 2000;
        economics.openReceivablesMinor['next-invoice'] -= 2000;
      }
      if (proof === 'previous restoration intent') {
        const work = (await planAdjustmentDelivery(f.scope, false)).work;
        const restoration = work.find(step => step.step === 'credit_restoration')!;
        expect(restoration).toMatchObject({ state: 'waiting', reason: 'awaiting_credit_application_mapping' });
        await db('algapay_accounting_evidence').insert({
          tenant: f.tenant, op_id: credit.op_id, kind: 'write_started',
          evidence: { step: restoration.step, reference: restoration.reference, effectId: restoration.effectId },
        });
      }
      const requests: AdjustmentAccountingStepRequest[] = [];
      const lookup = vi.fn(async (request: AdjustmentAccountingStepRequest) => {
        if (request.step === 'credit_restoration' && !request.prerequisiteIds.application) {
          if (proof === 'unavailable') return { kind: 'unavailable' } as const;
          if (proof === 'contradictory') return { kind: 'found', record: f.recordFor(request) } as const;
          if (proof === 'wrong identity') return { kind: 'absent', ...request, reference: 'wrong' } as const;
        }
        return f.provider.lookup(request);
      });
      const provider: AdjustmentAccountingProvider = {
        ...f.provider, lookup,
        write: async (request, evidence) => {
          requests.push(request);
          if (request.step === 'credit_restoration') {
            expect(request.prerequisiteIds.application).toBe(f.remote.get(requests[0].reference)?.remoteId);
            economics.remainingCreditMinor += request.amountMinor!;
            economics.openReceivablesMinor['next-invoice'] += request.amountMinor!;
          }
          await f.provider.write(request, evidence);
        },
      };
      await concurrentlyRepair(f, provider);
      await f.run(db, provider);
      const lookedUp = lookup.mock.calls.map(([request]) => request.step);
      if (proof === 'previous restoration intent' || proof === 'unexpected application') expect(lookedUp).not.toContain('credit_restoration');
      else expect(lookedUp).toContain('credit_restoration');
      if (proof === 'absent') {
        expect(requests.map(request => request.step)).toEqual(['credit_application', 'credit_restoration']);
        expect(f.writes).toEqual([...writes, ...requests.map(request => request.reference)]);
      } else {
        expect(requests).toEqual([]);
        expect(f.writes).toEqual(writes);
      }
      for (const owner of [credit, cash]) expect(await f.rows().where({ op_id: owner.op_id }).first()).toMatchObject(
        proof === 'absent' ? { state: 'synced', pending_inbound: [], evidence: { differences: [] } } :
          { state: 'review', pending_inbound: expect.arrayContaining([expect.objectContaining({ identityConflict: true })]) },
      );
      expect(await new WorkflowTaskSyncExceptionService(db, f.tenant).countOpen(f.scope.targetRealm))
        .toBe(proof === 'absent' ? 0 : 2);
      expect(economics).toMatchObject(proof === 'unexpected application'
        ? { remainingCreditMinor: 3000, openReceivablesMinor: { 'next-invoice': 48000 } }
        : { remainingCreditMinor: 5000, openReceivablesMinor: { 'next-invoice': 50000 } });
      if (proof !== 'absent') expect(await db('algapay_accounting_steps')
        .where({ tenant: f.tenant, op_id: credit.op_id }).select('step')).toEqual([{ step: 'correction' }]);
      const after = await reconciliationPostingSnapshot(f.tenant);
      expect(after).toEqual(before);
      const invoice = after.invoices.find(row => row.invoice_id === target)!;
      const due = computeBalanceDue({ totalAmount: Number(invoice.total_amount), creditApplied: Number(invoice.credit_applied),
        totalPaid: after.payments.filter(row => row.invoice_id === target).reduce((sum, row) => sum + Number(row.amount), 0),
      });
      const available = Number(after.credits.find(row => row.refund_origin_leg_id === f.creditLeg?.leg_id)?.remaining_amount);
      expect({ due, available }).toEqual({ due: 50000, available: 5000 });
      captureReconciliationEvidence({ scenario: 'issued note with outstanding dependents', proof, dueMinor: due,
        creditMinor: available, providerSteps: requests.map(request => request.step) });
    }, 60_000,
  );

  it('T025 quarantines an unreferenced durable payment before generic import', async () => {
    const f = await reconciliationFixture('split');
    const credit = f.operations.find(op => op.operation === 'algapay_spendable_credit')!;
    await f.run();
    const target = await drawReconciliationCredit(f, 2000);
    await f.map('invoice', target, 'next-invoice');
    f.observedAmounts.get(credit.op_id)!.openReceivablesMinor['next-invoice'] = 50000;
    await f.run();
    const ref = f.writes.at(-1)!;
    const record = f.remote.get(ref)!;
    expect(record).toMatchObject({ step: 'credit_application', entityType: 'Payment' });
    const mapping = () => db('tenant_external_entity_mappings').where({
      tenant: f.tenant, alga_entity_type: 'algapay_credit_application', alga_entity_id: ref,
    });
    const savedMapping = await mapping().first();
    expect(savedMapping).toBeDefined();
    await mapping().delete();
    await runWithTenant(f.tenant, () => applyCreditToInvoiceInternal(f.tenant, f.user, f.clientId, target, 3000));
    const writes = [...f.writes];
    const before = await reconciliationPostingSnapshot(f.tenant);
    const { invoiceId } = await createInvoice(f.tenant, { totalAmount: 50000 });
    await f.map('invoice', invoiceId, 'ordinary-invoice');
    const payment = (externalId: string): AccountingExternalChange => ({
      entityType: 'Payment', externalId, deleted: false, syncToken: '2',
      normalized: {
        reference: externalId, currency: 'USD', totalCents: 1000, isCreditApplication: false,
        allocations: [{ externalInvoiceId: 'ordinary-invoice', amountCents: 1000 }],
      },
    });
    const poll = async (scope: typeof f.scope, changes: AccountingExternalChange[]) => {
      const adapter = {
        type: scope.adapterType, capabilities: () => ({ supportsChangePolling: true }),
        fetchChanges: async () => ({ changes, fetchedAt: host.clock.now().toISOString(), truncated: false }),
        adjustmentAccounting: async () => f.provider,
      } as unknown as AccountingExportAdapter;
      return runAccountingSyncCycle({ ...scope, adapter, force: true });
    };
    await updateAccountingSyncSettings(db, f.tenant, { autoSyncEnabled: true });
    expect(await poll(f.scope, [payment(record.remoteId), payment('ordinary-payment')]))
      .toMatchObject({ status: 'succeeded', stats: { paymentsApplied: 1 } });
    expect(await f.rows().where({ op_id: credit.op_id }).first()).toMatchObject({
      state: 'review', pending_inbound: [{ id: record.remoteId, type: 'Payment', version: '2' }],
    });
    expect(await db('invoice_payments').where({ tenant: f.tenant, invoice_id: invoiceId }))
      .toMatchObject([{ reference_number: 'ordinary-payment' }]);
    expect(await mapping().first()).toBeUndefined();
    expect(await db('algapay_accounting_steps').where({ tenant: f.tenant, reference: ref }).first())
      .toMatchObject({ op_id: credit.op_id, remote_id: record.remoteId });

    const other = { ...f.scope, targetRealm: 'company-b' };
    accountingQbo.set(f.tenant, other.targetRealm);
    const outside = await createInvoice(f.tenant, { totalAmount: 50000 });
    await f.ledger.insert({
      algaEntityType: 'invoice', algaEntityId: outside.invoiceId, externalEntityId: 'ordinary-invoice',
      targetRealm: other.targetRealm,
    });
    expect(await poll(other, [payment(record.remoteId)]))
      .toMatchObject({ status: 'succeeded', stats: { paymentsApplied: 1 } });
    expect(await db('invoice_payments').where({ tenant: f.tenant, invoice_id: outside.invoiceId }))
      .toMatchObject([{ reference_number: record.remoteId }]);
    // Generic payments are the only expected changes to the invoice ledger.
    const ids = [invoiceId, outside.invoiceId];
    const after = await reconciliationPostingSnapshot(f.tenant);
    expect({ ...after, invoices: after.invoices.filter(row => !ids.includes(row.invoice_id)),
      payments: after.payments.filter(row => !ids.includes(row.invoice_id)),
      transactions: after.transactions.filter(row => !ids.includes(row.invoice_id)) }).toEqual(before);
    expect(f.writes).toEqual(writes);

    accountingQbo.set(f.tenant, f.scope.targetRealm);
    await db('tenant_external_entity_mappings').insert(savedMapping);
    f.remote.set(ref, { ...record, version: '2' });
    await concurrentlyRepair(f, { ...f.provider, observe: async () => undefined });
    expect(await f.rows().where({ op_id: credit.op_id }).first()).toMatchObject({
      state: 'review', pending_inbound: [{ id: record.remoteId }],
    });
    expect(f.writes).toEqual(writes);
    await concurrentlyRepair(f, f.provider);
    expect(f.writes).toHaveLength(writes.length + 1);
    expect(await f.rows().where({ op_id: credit.op_id }).first()).toMatchObject({
      state: 'synced', pending_inbound: [], evidence: { differences: [] },
    });
    expect(await reconciliationPostingSnapshot(f.tenant)).toEqual(after);
  }, 60_000);

  it.each((['correction', 'cash_note_refund'] as const).flatMap(disputedStep =>
    (['absent', 'unavailable', 'ambiguous', 'contradictory', 'previous refund intent', 'refund mapping'] as const)
      .map(proof => ({ disputedStep, proof }))))(
    'T025 settles a dispute with an unissued cash sequence ($disputedStep, $proof)', async ({ disputedStep, proof }) => {
      const f = await reconciliationFixture('split', 'xero');
      const cash = f.operations.find(op => op.operation === 'algapay_cash_correction')!;
      const credit = f.operations.find(op => op.operation === 'algapay_spendable_credit')!;
      const cashRef = cash.algapay_effect_id!;
      const refundRef = `cash-note-refund:${cashRef}`;
      const creditRef = credit.algapay_effect_id!;
      await f.run(db, { ...f.provider, lookup: request => request.binding.operationId === cash.op_id
        ? Promise.resolve({ kind: 'unavailable' }) : f.provider.lookup(request) });
      expect(f.writes).toEqual([creditRef]);
      const note = f.remote.get(creditRef)!;
      const change = { externalId: note.remoteId, entityType: note.entityType, syncToken: '1', deleted: false };
      await filterAdjustmentEchoes(f.scope, [{ ...change, adjustmentReference: disputedStep === 'correction' ? cashRef : refundRef }]);
      const corrected = { ...note, version: 'corrected' };
      f.remote.set(creditRef, corrected);
      await filterAdjustmentEchoes(f.scope, [{ ...change, syncToken: corrected.version, adjustmentReference: creditRef }]);
      const before = await reconciliationPostingSnapshot(f.tenant);
      if (proof === 'previous refund intent') await db('algapay_accounting_evidence').insert({
        tenant: f.tenant, op_id: cash.op_id, kind: 'write_started',
        evidence: { step: 'cash_note_refund', reference: refundRef },
      });
      if (proof === 'refund mapping') await f.ledger.insert({
        algaEntityType: 'algapay_cash_note_refund', algaEntityId: cashRef, externalEntityId: 'existing-refund',
        targetRealm: f.scope.targetRealm, metadata: { organisationId: 'organisation-a', entityType: 'Payment' },
      });
      let mappedReads = 0;
      const provider: AdjustmentAccountingProvider = {
        ...f.provider,
        lookup: async request => {
          if (proof === 'absent' && request.reference === creditRef && mappedReads < 2) {
            mappedReads++;
            await vi.waitFor(() => expect(mappedReads).toBe(2), { timeout: 8000 });
          }
          if (request.reference === refundRef && !f.remote.has(cashRef)) {
            if (proof === 'unavailable' || proof === 'ambiguous') return { kind: proof };
            if (proof === 'contradictory') return { kind: 'found', record: f.recordFor(request) };
          }
          return f.provider.lookup(request);
        },
        write: async (request, evidence) => {
          if (request.step === 'cash_note_refund') expect(request.prerequisiteIds.cashNote).toBe(f.remote.get(cashRef)?.remoteId);
          await f.provider.write(request, evidence);
        },
      };
      await concurrentlyRepair(f, provider);
      for (const op of [cash, credit]) expect(await f.rows().where({ op_id: op.op_id }).first()).toMatchObject(
        proof === 'absent' ? { state: 'synced', pending_inbound: [], evidence: { differences: [] } } :
          { state: 'review', pending_inbound: expect.arrayContaining([expect.objectContaining({ identityConflict: true })]) },
      );
      expect(f.writes).toEqual(proof === 'absent' ? [creditRef, cashRef, refundRef] : [creditRef]);
      const cashMapping = await f.ledger.findByAlgaId('algapay_adjustment_effect', cashRef, f.scope.targetRealm);
      const refundMapping = await f.ledger.findByAlgaId('algapay_cash_note_refund', cashRef, f.scope.targetRealm);
      if (proof === 'absent') {
        expect(cashMapping).toMatchObject({ external_entity_id: f.remote.get(cashRef)!.remoteId });
        expect(refundMapping).toMatchObject({ external_entity_id: f.remote.get(refundRef)!.remoteId });
      } else {
        expect(cashMapping).toBeUndefined();
        if (proof === 'refund mapping') expect(refundMapping).toMatchObject({ external_entity_id: 'existing-refund' });
        else expect(refundMapping).toBeUndefined();
      }
      if (proof === 'absent') expect(mappedReads).toBe(2);
      expect(await new WorkflowTaskSyncExceptionService(db, f.tenant).countOpen(f.scope.targetRealm))
        .toBe(proof === 'absent' ? 0 : 2);
      expect(await reconciliationPostingSnapshot(f.tenant)).toEqual(before);
    }, 60_000);

  it.each([
    { scenario: 'edited note', liveVersion: '2', syncToken: '2' },
    { scenario: 'tokenless poll of an unchanged note', liveVersion: '1', syncToken: undefined },
  ])('T025 repairs a same-owner orphan ($scenario)', async ({ liveVersion, syncToken }) => {
    const f = await reconciliationFixture('split', 'xero');
    const cash = f.operations.find(op => op.operation === 'algapay_cash_correction')!;
    const ref = cash.algapay_effect_id!;
    const refund = `cash-note-refund:${ref}`;
    await f.run(db, { ...f.provider, supportsStep: step => step !== 'cash_note_refund' });
    const before = await reconciliationPostingSnapshot(f.tenant);
    const writes = [...f.writes];
    const note = f.remote.get(ref)!;
    const orphan = randomUUID();
    const mapping = () => db('tenant_external_entity_mappings').where({
      tenant: f.tenant, integration_type: f.scope.adapterType, external_entity_id: note.remoteId,
    });
    expect(await mapping().update({ alga_entity_id: orphan })).toBe(1);
    const liveNote = { ...note, version: liveVersion };
    f.remote.set(ref, liveNote);
    await filterAdjustmentEchoes(f.scope, [{
      entityType: note.entityType, externalId: note.remoteId, adjustmentReference: ref,
      deleted: false, ...(syncToken !== undefined ? { syncToken } : {}),
    }]);
    expect(await mapping().update({ alga_entity_id: ref })).toBe(1);
    const exceptions = new WorkflowTaskSyncExceptionService(db, f.tenant);
    const row = () => f.rows().where({ op_id: cash.op_id }).first();
    const tasks = () => db('workflow_tasks').where({ tenant: f.tenant })
      .whereRaw("context_data->>'entity_type' = ?", ['algapay_adjustment_inbound']);
    let fault: 'unavailable' | 'deleted' | 'reference' | 'link' | 'amount' | 'refund absence' | undefined;
    let overlappingReads = 0;
    const provider: AdjustmentAccountingProvider = {
      ...f.provider,
      lookup: async request => {
        if (fault === 'refund absence' && request.reference === refund) return { kind: 'unavailable' };
        if (request.reference === ref) {
          if (fault === 'unavailable') return { kind: 'unavailable' };
          if (!fault && overlappingReads < 2) {
            overlappingReads++;
            await vi.waitFor(() => expect(overlappingReads).toBe(2), { timeout: 8000 });
          }
        }
        return f.provider.lookup(request);
      },
      observe: async request => {
        const observed = await f.provider.observe(request);
        if (!observed || request.binding.operationId !== cash.op_id || request.steps.length !== 1) return observed;
        return { ...observed,
          sourceIds: fault === 'link' ? { ...observed.sourceIds, invoice: 'wrong-invoice' } : observed.sourceIds,
          economics: { ...observed.economics, cashMovementMinor: 0, remainingCreditMinor: 10000,
            effectMinor: fault === 'amount' ? 9999 : 10000 },
        };
      },
    };
    for (fault of ['unavailable', 'deleted', 'reference', 'link', 'amount', 'refund absence'] as const) {
      if (fault === 'deleted') f.remote.delete(ref);
      else f.remote.set(ref, fault === 'reference' ? { ...liveNote, reference: randomUUID() } : liveNote);
      await f.run(db, provider);
      expect(await row()).toMatchObject({ state: 'review', pending_inbound: [{ version: syncToken ?? null, reference: ref }] });
      expect(await exceptions.countOpen(f.scope.targetRealm)).toBe(2);
      expect(f.writes).toEqual(writes);
    }
    fault = undefined;
    await concurrentlyRepair(f, provider);
    expect(overlappingReads).toBe(2);
    expect(await row()).toMatchObject({ state: 'synced', pending_inbound: [], evidence: { differences: [] } });
    expect(await tasks()).toMatchObject([{ status: 'completed', context_data: {
      unresolved_observations: [], resolution_evidence: [{ observations: [{ remote: { version: syncToken ?? null, reference: ref } }] }],
    } }]);
    expect(await db('workflow_tasks').where({ tenant: f.tenant })
      .whereRaw("context_data->>'entity_id' = ?", [cash.op_id])).toMatchObject([{ status: 'completed' }]);
    expect(await exceptions.countOpen(f.scope.targetRealm)).toBe(0);
    expect(f.writes).toEqual([...writes, refund]);
    expect(await reconciliationPostingSnapshot(f.tenant)).toEqual(before);
  }, 60_000);

  it.each([true, false])('T025 replays a settled deletion with optional reference changed (original=%s)', async originalAttested => {
    const f = await reconciliationFixture('split', 'qbo');
    await f.run();
    const cash = f.operations.find(op => op.operation === 'algapay_cash_correction')!;
    const note = f.remote.get(cash.algapay_effect_id!)!;
    const snapshot = await reconciliationPostingSnapshot(f.tenant);
    const writes = [...f.writes];
    const row = () => f.rows().where({ op_id: cash.op_id }).first();
    const deletion = { entityType: note.entityType, externalId: note.remoteId, deleted: true, syncToken: '2' };
    const attested = { ...deletion, adjustmentReference: note.reference };
    const mapping = () => db('tenant_external_entity_mappings').where({
      tenant: f.tenant, integration_type: f.scope.adapterType, external_entity_id: note.remoteId,
    });
    if (originalAttested) {
      // Preserve the deletion baseline across ownership settlement and a
      // later ordinary replay after the local mapping is restored.
      expect(await mapping().update({ alga_entity_id: randomUUID() })).toBe(1);
    }
    await filterAdjustmentEchoes(f.scope, [originalAttested ? attested : deletion]);
    if (originalAttested) expect(await mapping().update({ alga_entity_id: note.effectId })).toBe(1);
    f.remote.set(note.reference, { ...note, version: '3' });
    await f.run();
    expect(await row()).toMatchObject({ state: 'synced', pending_inbound: [] });

    await filterAdjustmentEchoes(f.scope, [originalAttested ? deletion : attested]);
    const replay = await row();
    expect(replay).toMatchObject({ state: 'review', pending_inbound: [{ version: '2', deleted: true }] });
    for (const fault of ['missing', 'links', 'economics', 'deleted revision'] as const) {
      await f.run(db, { ...f.provider, observe: async request => {
        const observed = await f.provider.observe(request);
        if (request.binding.operationId !== cash.op_id || !observed) return observed;
        if (fault === 'missing') return;
        if (fault === 'links') return { ...observed, sourceIds: { ...observed.sourceIds, invoice: 'wrong-invoice' } };
        if (fault === 'economics') return { ...observed, economics: { ...observed.economics, cashMovementMinor: -9999 } };
        return { ...observed, records: observed.records.map(record => ({ ...record, version: '2' })) };
      } });
      expect(await row()).toMatchObject({ state: 'review', pending_inbound: replay.pending_inbound });
    }
    await concurrentlyRepair(f, f.provider);
    expect(await row()).toMatchObject({ state: 'synced', pending_inbound: [] });
    expect(await f.ledger.findByAlgaId('algapay_adjustment_effect', note.effectId, f.scope.targetRealm))
      .toMatchObject({ metadata: { syncToken: '3' } });
    await filterAdjustmentEchoes(f.scope, [
      { ...deletion, adjustmentReference: randomUUID() },
      { ...attested, syncToken: 'different-deletion' },
    ]);
    await concurrentlyRepair(f, f.provider);
    expect(await row()).toMatchObject({ state: 'review', pending_inbound: expect.arrayContaining([
      expect.objectContaining({ version: '2', identityConflict: true }),
      expect.objectContaining({ version: 'different-deletion', previouslyVerifiedVersion: '3' }),
    ]) });
    const audit = () => db('algapay_accounting_evidence').where({ tenant: f.tenant, op_id: cash.op_id })
      .whereIn('kind', ['inbound_identity_verified', 'inbound_ownership_verified'])
      .whereRaw("evidence->'inbound' @> ?::jsonb", [JSON.stringify([{ deleted: true, version: '2' }])])
      .orderBy('created_at');
    expect(await audit()).toMatchObject([1, 2].map(() => ({
      evidence: { inbound: [{ deleted: true, version: '2', previouslyVerifiedVersion: '1' }] },
    })));
    expect(f.writes).toEqual(writes);
    expect(await reconciliationPostingSnapshot(f.tenant)).toEqual(snapshot);
  }, 60_000);

  it.each(['restored', 'legacy token', 'missing proof', 'deleted version', 'unknown reference'] as const)(
    'T025 recovers an unmapped cash note after a deletion (%s)', async proof => {
      const f = await reconciliationFixture('split', 'xero');
      const cash = f.operations.find(op => op.operation === 'algapay_cash_correction')!;
      const cashRef = cash.algapay_effect_id!;
      const refundRef = `cash-note-refund:${cashRef}`;
      await db('accounting_sync_operations').where({ tenant: f.tenant, op_id: cash.op_id })
        .update({ created_at: db.raw("clock_timestamp() - interval '1 minute'") });
      const before = await reconciliationPostingSnapshot(f.tenant);
      const worker = await createTestDbConnection({ databaseName, recreate: false, runSeeds: false });
      await expect(f.run(worker, {
        ...f.provider, write: async request => {
          await f.provider.write(request);
          await worker.destroy();
        },
      })).rejects.toThrow();
      expect(f.writes).toEqual([cashRef]);
      const note = f.remote.get(cashRef)!;
      const mapping = () => f.ledger.findByAlgaId('algapay_adjustment_effect', cashRef, f.scope.targetRealm);
      expect(await mapping()).toBeUndefined();
      f.remote.set(cashRef, { ...note, version: '3' });
      const unknownReference = proof === 'unknown reference' ? randomUUID() : undefined;
      const deletion = { entityType: note.entityType, externalId: note.remoteId, deleted: true, syncToken: '2',
        adjustmentReference: unknownReference };
      const provider: AdjustmentAccountingProvider = {
        ...f.provider,
        observe: async request => {
          const observed = await f.provider.observe(request);
          if (!observed || request.binding.operationId !== cash.op_id || request.steps.length !== 1) return observed;
          return { ...observed, economics: { ...observed.economics, cashMovementMinor: 0, remainingCreditMinor: 10000 } };
        },
        write: async (request, evidence) => {
          if (request.step === 'cash_note_refund') expect(request.prerequisiteIds.cashNote).toBe(note.remoteId);
          await f.provider.write(request, evidence);
        },
      };
      await updateAccountingSyncSettings(db, f.tenant, { autoSyncEnabled: true });
      expect(await pollReconciliation(f, [deletion], provider)).toMatchObject({
        status: 'succeeded', stats: { paymentsApplied: 0, refundReceiptsSeen: 0 },
      });
      const row = () => f.rows().where({ op_id: cash.op_id }).first();
      if (unknownReference) {
        // No further poll after the standalone task is filed.
        const tasks = () => db('workflow_tasks').where({ tenant: f.tenant })
          .whereRaw("context_data->>'entity_type' = ?", ['algapay_adjustment_inbound']);
        const unrelatedReference = randomUUID();
        const unrelated = { ...deletion, adjustmentReference: unrelatedReference, deleted: false, syncToken: 'unrelated' };
        await filterAdjustmentEchoes(f.scope, [
          unrelated, { ...unrelated, externalId: 'different-note' }, { ...deletion, entityType: 'Payment' },
        ]);
        accountingXero.set(f.tenant, {
          ...accountingXero.get(f.tenant), 'connection-b': { connectionId: 'connection-b', xeroTenantId: 'organisation-b' },
        });
        await filterAdjustmentEchoes({ ...f.scope, targetRealm: 'connection-b' }, [deletion]);
        const localTask = () => tasks().whereRaw("context_data->>'realm' = ? AND context_data->'remote'->>'id' = ? AND context_data->'remote'->>'type' = ?",
          [f.scope.targetRealm, note.remoteId, note.entityType]).first();
        const incomingTask = await localTask();
        expect(incomingTask).toMatchObject({ status: 'pending', context_data: { unresolved_observations: [
          { remote: { deleted: true, reference: unknownReference } }, { remote: { reference: unrelatedReference } },
        ] } });
        const independentTasks = () => tasks().whereNot({ task_id: incomingTask.task_id }).orderBy('task_id');
        const independent = await independentTasks();
        expect(independent).toHaveLength(3);
        await f.rows().update({ lease_until: db.raw("clock_timestamp() - interval '1 second'") });
        f.setUnavailable(true);
        await concurrentlyRepair(f, provider);
        expect(await row()).toMatchObject({ state: 'review' });
        expect(f.writes).not.toContain(refundRef);
        f.setUnavailable(false);
        f.remote.set(cashRef, { ...note, version: '2' });
        await concurrentlyRepair(f, provider);
        expect(await row()).toMatchObject({ state: 'review', pending_inbound: [
          { reference: unknownReference, deleted: true, version: '2' },
        ] });
        expect(await mapping()).toMatchObject({ external_entity_id: note.remoteId });
        expect(f.writes).not.toContain(refundRef);
        f.remote.set(cashRef, { ...note, version: '3' });
        // Hold the first worker inside provider proof while the second tries
        // to reconcile the same operation.
        let releaseProof!: () => void;
        const heldProof = new Promise<void>(resolve => { releaseProof = resolve; });
        let readingProof = false;
        const worker = await createTestDbConnection({ databaseName, recreate: false, runSeeds: false });
        const active = f.run(worker, {
          ...provider,
          observe: async request => {
            if (request.binding.operationId === cash.op_id && request.steps.length === 1) {
              readingProof = true;
              await heldProof;
            }
            return provider.observe(request);
          },
        });
        try {
          await vi.waitFor(() => expect(readingProof).toBe(true), { timeout: 8000 });
          await f.run(db, provider);
          expect(f.writes).not.toContain(refundRef);
          expect(await localTask()).toMatchObject({ status: 'pending', context_data: {
            unresolved_observations: expect.arrayContaining([{ reason: 'inbound_adjustment_reference_unmatched',
              remote: expect.objectContaining({ reference: unknownReference, deleted: true }) }]),
          } });
        } finally {
          releaseProof();
          await active.finally(() => worker.destroy());
        }
        expect(await row()).toMatchObject({ state: 'synced', pending_inbound: [] });
        expect(await localTask()).toMatchObject({ status: 'pending', context_data: {
          unresolved_observations: [{ remote: { reference: unrelatedReference } }],
          resolution_evidence: [{ observations: [{ remote: { reference: unknownReference, deleted: true, version: '2' } }] }],
        } });
        expect(await independentTasks()).toEqual(independent);
        expect(f.writes.filter(ref => ref === cashRef)).toHaveLength(1);
        expect(f.writes.filter(ref => ref === refundRef)).toHaveLength(1);
        expect(await reconciliationPostingSnapshot(f.tenant)).toEqual(before);
        return;
      }
      expect(await row()).toMatchObject({ state: 'review', pending_inbound: [{ deleted: true, version: '2' }] });
      if (proof === 'legacy token') {
        const { pending_inbound: [observedDeletion] } = await row();
        await f.rows().where({ op_id: cash.op_id }).update({
          pending_inbound: JSON.stringify([{ ...observedDeletion, previouslyVerifiedVersion: '3' }]),
        });
      }
      await f.rows().update({ lease_until: db.raw("clock_timestamp() - interval '1 second'") });
      if (proof === 'missing proof') f.setUnavailable(true);
      if (proof === 'deleted version') f.remote.set(cashRef, { ...note, version: '2' });
      await concurrentlyRepair(f, provider);
      expect(f.writes.filter(ref => ref === cashRef)).toHaveLength(1);
      expect(await reconciliationPostingSnapshot(f.tenant)).toEqual(before);
      if (proof === 'missing proof' || proof === 'deleted version') {
        expect(f.writes).not.toContain(refundRef);
        expect(await row()).toMatchObject({ state: 'review', pending_inbound: [{ deleted: true, version: '2' }] });
        return;
      }
      expect(await row()).toMatchObject({ state: 'synced', pending_inbound: [], evidence: { differences: [] } });
      expect(f.writes.filter(ref => ref === refundRef)).toHaveLength(1);
      expect(await mapping()).toMatchObject({ external_entity_id: note.remoteId, metadata: { syncToken: '3' } });
      expect(await db('algapay_accounting_evidence').where({ tenant: f.tenant, op_id: cash.op_id,
        kind: 'inbound_identity_verified' })).toMatchObject([{ evidence: {
        inbound: [{ deleted: true, version: '2', previouslyVerifiedVersion: proof === 'legacy token' ? '3' : null }],
      } }]);
      expect(await new WorkflowTaskSyncExceptionService(db, f.tenant).countOpen(f.scope.targetRealm)).toBe(0);
    }, 60_000);

  it.each(['completed', 'cancelled'] as const)(
    'T025 keeps an unmatched deletion as evidence after its inbox task is %s without proof', async status => {
      const f = await reconciliationFixture('split', 'xero');
      const cash = f.operations.find(op => op.operation === 'algapay_cash_correction')!;
      const cashRef = cash.algapay_effect_id!;
      const refundRef = `cash-note-refund:${cashRef}`;
      await db('accounting_sync_operations').where({ tenant: f.tenant, op_id: cash.op_id })
        .update({ created_at: db.raw("clock_timestamp() - interval '1 minute'") });
      const before = await reconciliationPostingSnapshot(f.tenant);
      const worker = await createTestDbConnection({ databaseName, recreate: false, runSeeds: false });
      await expect(f.run(worker, {
        ...f.provider, write: async request => {
          await f.provider.write(request);
          await worker.destroy();
        },
      })).rejects.toThrow();
      const note = f.remote.get(cashRef)!;
      f.remote.set(cashRef, { ...note, version: '2' });
      const reference = randomUUID();
      await filterAdjustmentEchoes(f.scope, [{
        entityType: note.entityType, externalId: note.remoteId, deleted: true, syncToken: '2', adjustmentReference: reference,
      }]);
      const tasks = () => db('workflow_tasks').where({ tenant: f.tenant })
        .whereRaw("context_data->>'entity_type' = ?", ['algapay_adjustment_inbound']);
      // The generic inbox closes a task without a reason or provider reference.
      const dismiss = () => tasks().update({ status, completed_at: db.fn.now(), completed_by: f.user.user_id });
      expect(await dismiss()).toBe(1);
      await f.rows().update({ lease_until: db.raw("clock_timestamp() - interval '1 second'") });
      const provider: AdjustmentAccountingProvider = {
        ...f.provider,
        observe: async request => {
          const observed = await f.provider.observe(request);
          if (!observed || request.binding.operationId !== cash.op_id || request.steps.length !== 1) return observed;
          return { ...observed, economics: { ...observed.economics, cashMovementMinor: 0, remainingCreditMinor: 10000 } };
        },
      };
      const row = () => f.rows().where({ op_id: cash.op_id }).first();
      await concurrentlyRepair(f, provider);
      expect(await row()).toMatchObject({ state: 'review', pending_inbound: [{ deleted: true, version: '2', reference }] });
      expect(await f.state(cash)).toMatchObject({ state: 'review' });
      expect(f.writes).not.toContain(refundRef);
      expect(await tasks()).toMatchObject([{ status: 'pending', completed_at: null, completed_by: null,
        context_data: { unresolved_observations: [{ remote: { reference, deleted: true } }] } }]);

      // Dismissal between cycles does not prevent verified settlement.
      await dismiss();
      f.remote.set(cashRef, { ...note, version: '3' });
      await concurrentlyRepair(f, provider);
      expect(await row()).toMatchObject({ state: 'synced', pending_inbound: [] });
      expect(f.writes.filter(ref => ref === refundRef)).toHaveLength(1);
      expect(await tasks()).toMatchObject([{ status: 'completed', context_data: {
        unresolved_observations: [], resolution_evidence: [{ observations: [{ remote: { reference, deleted: true } }] }],
      } }]);
      await concurrentlyRepair(f, provider);
      expect(await tasks()).toMatchObject([{ status: 'completed' }]);
      expect(await f.state(cash)).toMatchObject({ state: 'synced' });
      expect(await reconciliationPostingSnapshot(f.tenant)).toEqual(before);
    }, 60_000);

  type Fixture = Awaited<ReturnType<typeof reconciliationFixture>>;

  /** A Xero split whose cash correction runs first, with its refund behind it. */
  async function resendFixture(target: 'correction' | 'cash_note_refund') {
    const f = await reconciliationFixture('split', 'xero');
    const cash = f.operations.find(op => op.operation === 'algapay_cash_correction')!;
    const credit = f.operations.find(op => op !== cash)!;
    const cashRef = cash.algapay_effect_id!;
    const refundRef = `cash-note-refund:${cashRef}`;
    await db('accounting_sync_operations').where({ tenant: f.tenant, op_id: cash.op_id })
      .update({ created_at: db.raw("clock_timestamp() - interval '1 minute'") });
    const provider: AdjustmentAccountingProvider = {
      ...f.provider,
      observe: async request => {
        const observed = await f.provider.observe(request);
        if (!observed || request.binding.operationId !== cash.op_id || request.steps.length !== 1) return observed;
        return { ...observed, economics: { ...observed.economics, cashMovementMinor: 0, remainingCreditMinor: 10000 } };
      },
    };
    const ref = target === 'correction' ? cashRef : refundRef;
    await updateAccountingSyncSettings(db, f.tenant, { autoSyncEnabled: true });
    return { f, cash, credit, cashRef, refundRef, ref, provider };
  }

  /** Run one repair on a worker that the supplied provider is expected to kill. */
  async function loseWorker(f: Fixture, provider: (worker: Knex) => AdjustmentAccountingProvider) {
    const worker = await createTestDbConnection({ databaseName, recreate: false, runSeeds: false });
    await expect(f.run(worker, provider(worker))).rejects.toThrow();
    await f.rows().update({ lease_until: db.raw("clock_timestamp() - interval '1 second'") });
  }

  function loseAfterAccepting(f: Fixture, base: AdjustmentAccountingProvider, ref: string) {
    return loseWorker(f, worker => ({
      ...base,
      write: async (request, evidence) => {
        await base.write(request, evidence);
        if (request.reference === ref) await worker.destroy();
      },
    }));
  }

  /** A person records the entry in accounting, then closes the held item with its provider reference. */
  async function closeManually(f: Fixture, opId: string, reference: string, base: AdjustmentAccountingProvider) {
    const op = f.operations.find(operation => operation.op_id === opId)!;
    const { evidence: intent } = await journalFor(f, opId, 'write_started')
      .whereRaw("evidence->>'reference' = ?", [reference]).first();
    const remoteId = `manual-${reference}`;
    f.remote.set(reference, { ...f.recordFor(intent), remoteId });
    const closing: AdjustmentAccountingProvider = { ...base, observe: async ({ binding, steps, sourceIds }) => ({
      binding, sourceIds, records: steps.map(step => f.remote.get(step.reference)!),
      economics: f.observedAmounts.get(binding.operationId)!,
    }) };
    const registry = vi.spyOn(AccountingAdapterRegistry, 'createDefault').mockResolvedValue({
      get: () => ({ adjustmentAccounting: async () => closing }),
    } as unknown as AccountingAdapterRegistry);
    try {
      await f.grantRecovery();
      const [permission] = await db('permissions').insert({
        tenant: f.tenant, resource: 'accounting_integrations', action: 'remote_mutate', msp: true,
      }).returning('permission_id');
      await db('role_permissions').insert({ tenant: f.tenant, role_id: f.roleId, permission_id: permission.permission_id });
      const { revision } = await f.rows().where({ op_id: op.op_id }).first();
      expect(await runWithApiKeyUser(f.user, () => manuallyReconcileAlgaPayAccountingAction({
        operationId: op.op_id, revision, reference: remoteId, reason: 'Finance confirmed the replacement accounting entry',
      }))).toEqual({ status: 'manually_reconciled' });
    } finally {
      registry.mockRestore();
    }
  }

  const journalFor = (f: Fixture, opId: string, kind: string) =>
    db('algapay_accounting_evidence').where({ tenant: f.tenant, op_id: opId, kind });

  it.each((['correction', 'cash_note_refund'] as const).flatMap(target =>
    (['unknown reference', 'no reference', 'acknowledged', 'absent read-back', 'found by recovery', 'found by poll'] as const)
      .map(evidence => [target, evidence] as const)))(
    'T025 never resends an accepted %s that was deleted before its mapping (%s)', async (target, evidence) => {
      const { f, cash, credit, cashRef, refundRef, ref, provider } = await resendFixture(target);
      const before = await reconciliationPostingSnapshot(f.tenant);
      let accepted: AdjustmentAccountingRemoteRecord | undefined;
      if (evidence === 'absent read-back') {
        await f.run(db, { ...provider, write: async (request, creditEvidence) => {
          await provider.write(request, creditEvidence);
          if (request.reference !== ref) return;
          accepted = f.remote.get(ref);
          f.remote.delete(ref);
        } });
        expect(await f.state(cash)).toMatchObject({ state: 'review', reason: 'accounting_lookup_absent' });
      } else if (evidence === 'acknowledged') {
        // Only the read-back is lost, so the journal holds the acknowledgement and nothing else.
        await loseWorker(f, worker => {
          let written = false;
          return { ...provider,
            write: async (request, creditEvidence) => {
              await provider.write(request, creditEvidence);
              written ||= request.reference === ref;
            },
            lookup: async request => {
              if (written && request.reference === ref) await worker.destroy();
              return provider.lookup(request);
            } };
        });
      } else {
        // The worker dies before write_returned, so an acknowledgement cannot carry these cases.
        await loseAfterAccepting(f, provider, ref);
      }
      accepted ??= f.remote.get(ref)!;
      const attempts = await journalFor(f, cash.op_id, 'write_started').whereRaw("evidence->>'reference' = ?", [ref]);
      expect(attempts).toHaveLength(1);
      expect((await journalFor(f, cash.op_id, 'write_returned'))
        .filter(row => row.evidence.attemptId === attempts[0].evidence.attemptId))
        .toHaveLength(['acknowledged', 'absent read-back'].includes(evidence) ? 1 : 0);
      expect(await db('algapay_accounting_steps').where({ tenant: f.tenant, reference: ref })).toEqual([]);

      if (evidence === 'found by recovery') {
        const connections = accountingXero.get(f.tenant)!;
        await f.run(db, { ...provider, lookup: async request => {
          const result = await provider.lookup(request);
          // The connection disappears after the read, so the record is seen but never mapped.
          if (request.reference === ref) accountingXero.delete(f.tenant);
          return result;
        } });
        accountingXero.set(f.tenant, connections);
        expect(await db('algapay_accounting_steps').where({ tenant: f.tenant, reference: ref })).toEqual([]);
      } else if (evidence === 'found by poll') {
        await filterAdjustmentEchoes(f.scope, [{
          entityType: 'Payment', externalId: 'someone-elses-payment', deleted: false, syncToken: '1',
        }], { type: f.scope.adapterType, adjustmentAccounting: async () => provider } as unknown as AccountingExportAdapter);
      }
      f.remote.delete(ref);

      const polled = evidence === 'unknown reference' || evidence === 'no reference';
      if (polled) {
        const deletion = { entityType: accepted.entityType, externalId: accepted.remoteId, deleted: true, syncToken: '2',
          ...(evidence === 'unknown reference' ? { adjustmentReference: randomUUID() } : {}) };
        for (let replay = 0; replay < 2; replay++) {
          const cycle = await pollReconciliation(f, [deletion], provider);
          expect(cycle).toMatchObject({ status: 'succeeded' });
          // An unowned deletion is still offered to the ordinary import.
          if (replay === 0 && evidence === 'no reference' && accepted.entityType === 'Payment') {
            expect(cycle).toMatchObject({ stats: { paymentsSkipped: 1 } });
          }
        }
      }

      await concurrentlyRepair(f, provider);
      await f.run(db, provider);
      await concurrentlyRepair(f, provider);
      const reason = polled ? 'possible_remote_deletion' : 'accepted_remote_record_missing';
      expect(f.writes.filter(reference => reference === ref)).toHaveLength(1);
      expect(f.writes.filter(reference => reference === refundRef)).toHaveLength(target === 'correction' ? 0 : 1);
      // The other operation had no earlier intent, so the deletion did not hold its first write.
      expect(f.writes.filter(reference => reference === credit.algapay_effect_id)).toHaveLength(1);
      expect(await f.state(cash)).toMatchObject({ state: 'review', reason });
      // Two polls of the same deletion leave one saved observation.
      expect(await journalFor(f, cash.op_id, 'unowned_deletion_observed'))
        .toHaveLength(evidence === 'no reference' ? 1 : 0);
      const exceptions = () => db('workflow_tasks').where({ tenant: f.tenant, status: 'pending' })
        .whereRaw("context_data->>'entity_id' = ?", [cash.op_id]);
      expect(await exceptions()).toMatchObject([{ context_data: { reason, ownerAction: 'verify_provider_effect' } }]);
      expect(await reconciliationPostingSnapshot(f.tenant)).toEqual(before);

      if (target === 'correction') {
        // The way out here: a person re-enters it under the stable reference.
        f.remote.set(ref, { ...accepted, remoteId: `manual-${ref}` });
        await concurrentlyRepair(f, provider);
        expect(await f.ledger.findByAlgaId('algapay_adjustment_effect', cashRef, f.scope.targetRealm))
          .toMatchObject({ external_entity_id: `manual-${ref}` });
        expect(f.writes.filter(reference => reference === refundRef)).toHaveLength(1);
      } else {
        await closeManually(f, cash.op_id, ref, provider);
        expect(await f.state(cash)).toMatchObject({ state: 'manually_reconciled' });
        expect(await exceptions()).toEqual([]);
      }
      expect(f.writes.filter(reference => reference === ref)).toHaveLength(1);
      expect(await reconciliationPostingSnapshot(f.tenant)).toEqual(before);
    }, 60_000);

  it('T025 closes a held correction that has no mapping through manual reconciliation', async () => {
    const f = await reconciliationFixture('split');
    const cash = f.operations.find(op => op.operation === 'algapay_cash_correction')!;
    const ref = cash.algapay_effect_id!;
    await db('accounting_sync_operations').where({ tenant: f.tenant, op_id: cash.op_id })
      .update({ created_at: db.raw("clock_timestamp() - interval '1 minute'") });
    const before = await reconciliationPostingSnapshot(f.tenant);
    await loseAfterAccepting(f, f.provider, ref);
    f.remote.delete(ref);
    await filterAdjustmentEchoes(f.scope, [{
      entityType: 'CreditMemo', externalId: `remote-${ref}`, deleted: true, syncToken: '2', adjustmentReference: randomUUID(),
    }]);
    await concurrentlyRepair(f, f.provider);
    expect(await f.state(cash)).toMatchObject({ state: 'review', reason: 'possible_remote_deletion' });
    expect(await f.ledger.findByAlgaId('algapay_adjustment_effect', ref, f.scope.targetRealm)).toBeUndefined();
    await closeManually(f, cash.op_id, ref, f.provider);
    await concurrentlyRepair(f, f.provider);
    expect(await f.state(cash)).toMatchObject({ state: 'manually_reconciled' });
    expect(f.writes.filter(reference => reference === ref)).toHaveLength(1);
    expect(await reconciliationPostingSnapshot(f.tenant)).toEqual(before);
  }, 60_000);

  it('T025 holds a timed-out write when a deletion is filed during its lookup', async () => {
    const { f, cash, ref, provider } = await resendFixture('correction');
    let attempts = 0;
    await f.run(db, { ...provider, write: async (request, evidence) => {
      if (request.reference === ref) { attempts++; throw new Error('Synthetic accounting timeout'); }
      await provider.write(request, evidence);
    } });
    await f.run(db, { ...provider,
      lookup: async request => {
        if (request.reference === ref) await filterAdjustmentEchoes(f.scope, [{
          entityType: 'CreditMemo', externalId: 'unknown-note', deleted: true, syncToken: '2',
          adjustmentReference: randomUUID(),
        }]);
        return provider.lookup(request);
      },
      write: async (request, evidence) => {
        if (request.reference === ref) attempts++;
        await provider.write(request, evidence);
      } });
    expect(attempts).toBe(1);
    expect(f.writes).not.toContain(ref);
    expect(await f.state(cash)).toMatchObject({ state: 'review', reason: 'possible_remote_deletion' });
  }, 60_000);

  it.each(['no deletion', 'a deletion observed before the first intent', 'an ordinary record deletion'] as const)(
    'T025 still retries a timed-out write once with %s', async evidence => {
      const { f, cash, ref, provider } = await resendFixture('correction');
      const deletion = { entityType: 'Payment' as const, externalId: 'ordinary-payment', deleted: true, syncToken: '2' };
      if (evidence === 'a deletion observed before the first intent') {
        await filterAdjustmentEchoes(f.scope, [{ ...deletion, adjustmentReference: randomUUID() }]);
      }
      if (evidence === 'an ordinary record deletion') await f.map('invoice_payment', randomUUID(), deletion.externalId);
      let attempts = 0;
      const timingOut: AdjustmentAccountingProvider = { ...provider, write: async (request, creditEvidence) => {
        if (request.reference === ref && ++attempts === 1) throw new Error('Synthetic accounting timeout');
        await provider.write(request, creditEvidence);
      } };
      await f.run(db, timingOut);
      expect(await f.state(cash)).toMatchObject({ state: 'review', reason: 'accounting_lookup_absent' });
      if (evidence === 'an ordinary record deletion') {
        expect(await pollReconciliation(f, [deletion], timingOut)).toMatchObject({
          status: 'succeeded', stats: { paymentsReversed: 1 },
        });
        expect(await journalFor(f, cash.op_id, 'unowned_deletion_observed')).toEqual([]);
      } else {
        await f.run(db, timingOut);
      }
      expect(attempts).toBe(2);
      expect(f.writes.filter(reference => reference === ref)).toHaveLength(1);
    }, 60_000);

  it.each(['complete', 'missing organisation metadata', 'stale organisation metadata',
    'attested durable owner', 'attested redirected owner', 'single missing organisation', 'single stale organisation',
    'stale mapping reference', 'still conflicting', 'unavailable', 'independent claim'] as const)(
    'T025 recovers conflicting durable and external mapping owners (%s)', async proof => {
      const f = await reconciliationFixture('split', 'xero');
      const cash = f.operations.find(op => op.operation === 'algapay_cash_correction')!;
      const credit = f.operations.find(op => op.operation === 'algapay_spendable_credit')!;
      const cashRef = cash.algapay_effect_id!;
      const creditRef = credit.algapay_effect_id!;
      const refundRef = `cash-note-refund:${cashRef}`;
      const missingOrganisation = proof === 'missing organisation metadata';
      const staleOrganisation = proof === 'stale organisation metadata';
      const single = proof === 'single missing organisation' || proof === 'single stale organisation';
      const attestedRedirect = proof === 'attested redirected owner';
      const attestedDurable = proof === 'attested durable owner';
      const verifyMetadataRepair = missingOrganisation || staleOrganisation || attestedDurable || attestedRedirect;
      const owners = single ? [cash] : [cash, credit];
      const provider: AdjustmentAccountingProvider = {
        ...f.provider, observe: async request => {
          const observed = await f.provider.observe(request);
          if (!observed || request.binding.operationId !== cash.op_id || request.steps.length !== 1) return observed;
          return { ...observed, economics: { ...observed.economics, cashMovementMinor: 0, remainingCreditMinor: 10000 } };
        },
      };
      await f.run(db, { ...provider, supportsStep: step => step !== 'cash_note_refund' });
      const note = f.remote.get(cashRef)!;
      const otherRealm = 'connection-b';
      const otherEffect = randomUUID();
      const otherMapping = () => db('tenant_external_entity_mappings').where({
        tenant: f.tenant, alga_entity_id: otherEffect, external_realm_id: otherRealm,
      }).first();
      if (single) {
        // Reuse the provider ID in another organisation, where it is a separate record.
        await f.ledger.insert({
          algaEntityType: 'algapay_adjustment_effect', algaEntityId: otherEffect, externalEntityId: note.remoteId,
          targetRealm: otherRealm, metadata: { organisationId: 'organisation-b', entityType: note.entityType, syncToken: 'edited' },
        });
      }
      const otherBefore = await otherMapping();
      const mapping = (ref: string) => db('tenant_external_entity_mappings').where({
        tenant: f.tenant, alga_entity_type: 'algapay_adjustment_effect', alga_entity_id: ref,
      });
      const original = await mapping(cashRef).first();
      const peer = await mapping(creditRef).first();
      const redirectedMetadata = { ...original.metadata, adjustmentReference: single ? cashRef : creditRef };
      if (missingOrganisation || proof === 'single missing organisation') delete redirectedMetadata.organisationId;
      if (staleOrganisation || proof === 'single stale organisation') redirectedMetadata.organisationId = 'foreign';
      if (!single) await mapping(creditRef).delete();
      expect(await mapping(cashRef).update({ alga_entity_id: single ? cashRef : creditRef,
        ...(proof === 'stale mapping reference' ? {} : { metadata: redirectedMetadata }),
      })).toBe(1);
      f.remote.set(cashRef, { ...note, version: 'edited' });
      const before = await reconciliationPostingSnapshot(f.tenant);
      const change = { entityType: note.entityType, externalId: note.remoteId, deleted: false, syncToken: 'edited',
        ...(attestedRedirect || attestedDurable ? { adjustmentReference: attestedRedirect ? creditRef : cashRef } : {}),
      };
      await updateAccountingSyncSettings(db, f.tenant, { autoSyncEnabled: true });
      expect(await pollReconciliation(f, [change], provider)).toMatchObject({
        status: 'succeeded', stats: { paymentsApplied: 0, refundReceiptsSeen: 0 },
      });
      const row = (op: AccountingSyncOperation) => f.rows().where({ op_id: op.op_id }).first();
      const exceptions = new WorkflowTaskSyncExceptionService(db, f.tenant);
      const pending = {
        id: note.remoteId, version: 'edited', identityConflict: true,
        ownershipConflict: {
          ...(!attestedRedirect ? { source: 'external_mapping' } : {}),
          mappedClaims: [{ operationId: cash.op_id, step: 'correction', reference: cashRef }],
          referenceClaim: { operationId: single ? cash.op_id : credit.op_id, step: 'correction',
            ...(!attestedRedirect ? { effectId: single ? cashRef : creditRef } : {}),
            reference: single || proof === 'stale mapping reference' ? cashRef : creditRef },
        },
      };
      for (const op of owners) expect(await row(op)).toMatchObject({
        state: 'review', pending_inbound: [pending],
      });
      const [quarantined] = (await row(cash)).pending_inbound;
      for (const op of owners) expect((await row(op)).pending_inbound).toEqual([quarantined]);
      expect(quarantined.ownershipConflict.evidence).toMatchObject({
        durable: { operationId: cash.op_id, reference: cashRef },
        mappings: [{
          effectId: single ? cashRef : creditRef, boundOrganisationId: 'organisation-a',
          organisationId: redirectedMetadata.organisationId ?? null, reference: proof === 'stale mapping reference' ? cashRef : redirectedMetadata.adjustmentReference,
        }],
        ...(attestedDurable || attestedRedirect ? { attested: { reference: change.adjustmentReference } } : {}),
      });
      expect(await exceptions.countOpen(f.scope.targetRealm)).toBe(owners.length);
      expect(f.writes).not.toContain(refundRef);
      if (proof !== 'still conflicting') {
        const restoredMetadata = { ...original.metadata };
        if (staleOrganisation) restoredMetadata.organisationId = redirectedMetadata.organisationId;
        await mapping(single ? cashRef : creditRef).update({ alga_entity_id: cashRef, metadata: restoredMetadata });
        if (!single) await db('tenant_external_entity_mappings').insert(peer);
        if (attestedRedirect) {
          f.remote.set(cashRef, { ...note, version: 'corrected' });
          await filterAdjustmentEchoes(f.scope, [{ ...change, adjustmentReference: cashRef, syncToken: 'corrected' }]);
        }
        if (staleOrganisation) {
          await concurrentlyRepair(f, provider);
          for (const op of owners) expect(await row(op)).toMatchObject({
            state: 'review', pending_inbound: expect.arrayContaining([quarantined]),
          });
          expect(await exceptions.countOpen(f.scope.targetRealm)).toBe(2);
          expect(f.writes).not.toContain(refundRef);
          await mapping(cashRef).update({ metadata: original.metadata });
        }
      }
      if (proof === 'unavailable') f.setUnavailable(true);
      if (proof === 'independent claim') await filterAdjustmentEchoes(f.scope, [{
        ...change, externalId: 'unconfirmed-credit-note', adjustmentReference: creditRef,
      }]);
      const originalWrites = [...f.writes];
      if (single) {
        await concurrentlyRepair(f, {
          ...provider, observe: async request => request.binding.operationId === cash.op_id ? undefined : provider.observe(request),
        });
        expect(await row(cash)).toMatchObject({ state: 'review', pending_inbound: [pending] });
        expect(await exceptions.countOpen(f.scope.targetRealm)).toBe(1);
        expect(f.writes).toEqual(originalWrites);
      }
      if (verifyMetadataRepair) {
        for (const contradiction of ['identity', 'economics', 'missing durable proof', 'missing peer proof'] as const) {
          await concurrentlyRepair(f, {
            ...provider,
            lookup: async request => {
              if ((contradiction === 'missing durable proof' && request.reference === cashRef) ||
                (contradiction === 'missing peer proof' && request.reference === creditRef)) return { kind: 'unavailable' };
              const result = await provider.lookup(request);
              if (contradiction !== 'identity' || request.reference !== creditRef || result.kind !== 'found') return result;
              return { kind: 'found', record: { ...result.record, binding: { ...result.record.binding, organisationId: 'foreign' } } };
            },
            observe: async request => {
              const observed = await provider.observe(request);
              if (contradiction !== 'economics' || request.binding.operationId !== credit.op_id || !observed) return observed;
              return { ...observed, economics: { ...observed.economics,
                remainingCreditMinor: observed.economics.remainingCreditMinor + 1 } };
            },
          });
          for (const op of owners) expect(await row(op)).toMatchObject({
            state: 'review', pending_inbound: expect.arrayContaining([quarantined]),
          });
          expect(await exceptions.countOpen(f.scope.targetRealm)).toBe(2);
          expect(f.writes).toEqual(originalWrites);
        }
      }
      let overlappingReads = 0;
      await concurrentlyRepair(f, verifyMetadataRepair ? {
        ...provider,
        lookup: async request => {
          if (request.reference === cashRef && overlappingReads < 2) {
            overlappingReads++;
            await vi.waitFor(() => expect(overlappingReads).toBe(2), { timeout: 8000 });
          }
          return provider.lookup(request);
        },
      } : provider);
      if (verifyMetadataRepair) expect(overlappingReads).toBe(2);
      expect(await reconciliationPostingSnapshot(f.tenant)).toEqual(before);
      if (proof === 'still conflicting' || proof === 'unavailable') {
        for (const op of owners) expect(await row(op)).toMatchObject({
          state: 'review', pending_inbound: [{ id: note.remoteId, version: 'edited' }],
        });
        expect(await exceptions.countOpen(f.scope.targetRealm)).toBe(2);
        expect(f.writes).not.toContain(refundRef);
        return;
      }
      expect(await row(cash)).toMatchObject({ state: 'synced', pending_inbound: [], evidence: { differences: [] } });
      expect(await row(credit)).toMatchObject(proof === 'independent claim'
        ? { state: 'review', pending_inbound: [{ id: 'unconfirmed-credit-note' }] }
        : { state: 'synced', pending_inbound: [], evidence: { differences: [] } });
      expect(await exceptions.countOpen(f.scope.targetRealm)).toBe(proof === 'independent claim' ? 1 : 0);
      expect(f.writes).toEqual([...originalWrites, refundRef]);
      expect(await mapping(cashRef).first()).toMatchObject({ external_entity_id: note.remoteId, metadata: { syncToken: attestedRedirect ? 'corrected' : 'edited' } });
      expect(await mapping(creditRef).first()).toMatchObject({ external_entity_id: peer.external_entity_id });
      expect(await f.ledger.findByAlgaId('algapay_cash_note_refund', cashRef, f.scope.targetRealm))
        .toMatchObject({ external_entity_id: f.remote.get(refundRef)!.remoteId });
      expect(await otherMapping()).toEqual(otherBefore);
      for (const op of owners) expect(await db('algapay_accounting_evidence')
        .where({ tenant: f.tenant, op_id: op.op_id, kind: 'inbound_ownership_verified' }))
        .toMatchObject([{ evidence: { inbound: [{ id: note.remoteId, version: 'edited' }] } }]);
      if (single || attestedDurable || attestedRedirect) captureReconciliationEvidence({
        scenario: proof, affectedOwners: owners.length, overlappingReads,
        dependentWrites: 1, unrelatedOrganisationUnchanged: single, localPostingUnchanged: true,
      });
    }, 60_000);

  it.each(['overlap', 'ambiguous acceptance', 'unexplained balance', 'pending peer draw', 'uncertain peer draw', 'deleted peer draw'] as const)(
    'T025 verifies invoice-wide outstanding draws (%s)', async scenario => {
      const f = await reconciliationFixture('split', 'qbo', 2000);
      const first = f.operations.find(op => op.operation === 'algapay_spendable_credit')!;
      const seeded = await f.seedAdjustment(1000, 3000);
      const leg = seeded.creditLeg!;
      const attempt = (await algapayAdjustmentTables(db, f.tenant).attempts().latest(seeded.adjustment.adjustment_id, leg.leg_id))!;
      await issueRefundCredit(db, {
        tenant: f.tenant, adjustmentId: seeded.adjustment.adjustment_id, legId: leg.leg_id, attemptId: attempt.attempt_id,
      });
      const second = (await adjustmentAccounting(f.tenant) as AccountingSyncOperation[])
        .find(op => op.operation === 'algapay_spendable_credit' && op.op_id !== first.op_id)!;
      f.observedAmounts.set(second.op_id, {
        ...f.observedAmounts.get(first.op_id)!, effectMinor: 3000, taxReductionMinor: 300, revenueReductionMinor: 2700,
        remainingCreditMinor: 3000, openReceivablesMinor: { 'original-invoice': 0 },
      });
      await f.run();
      // Pin drawdown order independently of clock resolution and insert order.
      const tracked = db('credit_tracking').where({ tenant: f.tenant, client_id: f.clientId });
      await tracked.clone().where({ refund_origin_leg_id: f.creditLeg!.leg_id })
        .update({ created_at: new Date('2020-01-01') });
      await tracked.clone().where({ refund_origin_leg_id: leg.leg_id })
        .update({ created_at: new Date('2020-01-02') });
      await tracked.clone().whereNull('refund_origin_leg_id').update({ created_at: new Date('2020-01-03') });
      const credits = [first, second];
      for (const credit of credits) expect(await f.state(credit)).toMatchObject({ state: 'synced' });
      const target = await drawReconciliationCredit(f, 2000);
      await runWithTenant(f.tenant, () => applyCreditToInvoiceInternal(f.tenant, f.user, f.clientId, target, 3000));
      await f.map('invoice', target, 'shared-invoice');
      const effects = await db('algapay_adjustment_effects').where({
        tenant: f.tenant, effect_kind: 'credit_application',
      }).orderBy('amount_minor');
      expect(effects.map(row => [row.leg_id, Number(row.amount_minor)]))
        .toEqual([[f.creditLeg!.leg_id, 2000], [leg.leg_id, 3000]]);
      expect(Number((await db('invoices').where({ tenant: f.tenant, invoice_id: target }).first()).credit_applied)).toBe(5000);
      const snapshot = await reconciliationPostingSnapshot(f.tenant);
      let invoiceOpenMinor = scenario === 'unexplained balance' ? 49999 : 50000;
      const receipts: [number, number][] = [];
      const changes = credits.map(credit => {
        const note = f.remote.get(credit.algapay_effect_id!)!;
        const updated = { ...note, version: 'updated-note' };
        f.remote.set(note.reference, updated);
        return {
          externalId: note.remoteId, entityType: note.entityType, deleted: false, syncToken: updated.version,
          adjustmentReference: note.reference,
        };
      });
      await filterAdjustmentEchoes(f.scope, changes);
      const initialWrites = [...f.writes];
      const reads: number[] = [];
      let uncertain: string | undefined;
      let declinePeerBeforeAcceptance = scenario === 'uncertain peer draw';
      const provider: AdjustmentAccountingProvider = {
        ...f.provider,
        lookup: async request => request.reference === uncertain
          ? { kind: 'unavailable' } : f.provider.lookup(request),
        inspectCreditApplication: async request => {
          const economics = f.observedAmounts.get(request.binding.operationId)!;
          const note = f.remote.get(request.binding.sourceEffectId)!;
          const evidence = {
            ...request, creditNoteId: note.remoteId, invoiceId: 'shared-invoice', currency: economics.currency,
            creditNoteVersion: note.version, invoiceVersion: String(invoiceOpenMinor), compatible: true,
            availableCreditMinor: economics.remainingCreditMinor, invoiceOpenMinor, amountMinor: request.amountMinor!,
          };
          reads.push(invoiceOpenMinor);
          if (scenario === 'overlap' && reads.length <= 2) {
            await vi.waitFor(() => expect(reads.length).toBeGreaterThanOrEqual(2), { timeout: 8000 });
          }
          return evidence;
        },
        write: async (request, evidence) => {
          if (request.step !== 'credit_application') return f.provider.write(request, evidence);
          if (declinePeerBeforeAcceptance && request.reference === effects[1].effect_id) {
            uncertain = request.reference;
            throw new Error('Fixture lost response before provider acceptance');
          }
          f.writes.push(request.reference);
          if (evidence?.invoiceVersion !== String(invoiceOpenMinor)) throw new Error('Stale invoice precondition');
          receipts.push([invoiceOpenMinor, request.amountMinor!]);
          invoiceOpenMinor -= request.amountMinor!;
          f.observedAmounts.get(request.binding.operationId)!.remainingCreditMinor -= request.amountMinor!;
          f.remote.set(request.reference, f.recordFor(request));
          if (scenario === 'ambiguous acceptance' && receipts.length === 1) {
            uncertain = request.reference;
            throw new Error('Response lost after provider acceptance');
          }
        },
        observe: async request => {
          const proof = await f.provider.observe(request);
          return proof && { ...proof, economics: { ...proof.economics,
            openReceivablesMinor: Object.fromEntries(request.invoiceIds.map(id =>
              [id, id === 'shared-invoice' ? invoiceOpenMinor : 0])),
          } };
        },
      };
      if (scenario === 'ambiguous acceptance') {
        await f.run(db, provider);
        expect(receipts, JSON.stringify(await f.rows().select('reason', 'evidence'))).toHaveLength(1);
        expect(await f.ledger.findByAlgaId('algapay_credit_application', uncertain!, f.scope.targetRealm)).toBeUndefined();
        // The unexplained change masks the first draw in the invoice total.
        // A competing write must stay held while that acceptance is unresolved.
        const actual = invoiceOpenMinor;
        invoiceOpenMinor = 50000;
        await concurrentlyRepair(f, provider);
        expect(receipts).toHaveLength(1);
        expect(f.writes).toHaveLength(initialWrites.length + 1);
        invoiceOpenMinor = actual;
        uncertain = undefined;
      }
      if (scenario === 'pending peer draw' || scenario === 'uncertain peer draw') {
        if (scenario === 'pending peer draw') uncertain = effects[1].effect_id;
        await f.run(db, provider);
        expect(receipts).toEqual([[50000, 2000]]);
        const mismatch = {
          state: 'review', reason: 'accounting_economics_mismatch', evidence: {
            differences: [{ field: 'openReceivablesMinor.shared-invoice', expected: 45000, observed: 48000, deltaMinor: '3000' }],
          },
        };
        expect(await f.rows().where({ op_id: first.op_id }).first()).toMatchObject(mismatch);
        expect(await f.state(first)).toMatchObject(mismatch);
        expect(await db('workflow_tasks').where({ tenant: f.tenant, status: 'pending' })
          .whereRaw("context_data->>'entity_id' = ?", [first.op_id]).first()).toMatchObject({
          context_data: {
            ownerAction: 'complete_outstanding_accounting_draw',
            outstandingDraws: [{ invoiceId: 'shared-invoice', outstandingMinor: '3000', expected: 45000, observed: 48000 }],
          },
        });
        captureReconciliationEvidence({ scenario, expectedMinor: 45000, observedMinor: 48000, outstandingMinor: 3000 });

        // An unrelated provider adjustment makes the balances agree while the draw remains unverified.
        invoiceOpenMinor = 45000;
        await f.run(db, provider);
        expect(receipts).toEqual([[50000, 2000]]);
        expect(f.remote.has(effects[1].effect_id)).toBe(false);
        const masked = {
          state: 'review', reason: 'accounting_peer_credit_unverified', evidence: {
            differences: [],
            observed: { economics: { openReceivablesMinor: { 'shared-invoice': 45000 } } },
            expected: { economics: { openReceivablesMinor: { 'shared-invoice': 45000 } } },
          },
        };
        expect(await f.rows().where({ op_id: first.op_id }).first()).toMatchObject(masked);
        expect(await f.state(first)).toMatchObject(masked);
        expect(await db('workflow_tasks').where({ tenant: f.tenant, status: 'pending' })
          .whereRaw("context_data->>'entity_id' = ?", [first.op_id]).first()).toMatchObject({
          context_data: {
            ownerAction: 'complete_outstanding_accounting_draw',
            outstandingDraws: [{
              invoiceId: 'shared-invoice', reference: effects[1].effect_id, outstandingMinor: '3000',
              uncertain: scenario === 'uncertain peer draw', expected: 45000, observed: 45000,
            }],
          },
        });

        // Legacy workers could already have persisted a synced row with these equal balances.
        const firstRow = f.rows().where({ op_id: first.op_id });
        const { evidence } = await firstRow.clone().first();
        const { peerCreditActivity: _peers, ...legacyExpected } = evidence.expected;
        await firstRow.clone().update({ state: 'synced', reason: null, evidence: { ...evidence, expected: legacyExpected } });
        expect(await f.state(first)).toMatchObject(masked);

        // Remove the unrelated provider adjustment before permitting the real draw.
        invoiceOpenMinor = 48000;
        declinePeerBeforeAcceptance = false;
        uncertain = undefined;
      }
      await concurrentlyRepair(f, provider);
      await concurrentlyRepair(f, provider);
      if (scenario === 'unexplained balance') {
        expect(f.writes).toEqual(initialWrites);
        expect(invoiceOpenMinor).toBe(49999);
        for (const credit of credits) expect(await f.rows().where({ op_id: credit.op_id }).first())
          .toMatchObject({ state: 'review', pending_inbound: [expect.objectContaining({ version: 'updated-note' })] });
      } else {
        expect(reads[0]).toBe(50000);
        if (scenario === 'overlap') expect(reads.slice(0, 2)).toEqual([50000, 50000]);
        expect(receipts, JSON.stringify(await f.rows().select('reason', 'evidence'))).toHaveLength(2);
        expect(receipts[1][0]).toBe(50000 - receipts[0][1]);
        expect(invoiceOpenMinor).toBe(45000);
        const draws = f.writes.slice(initialWrites.length);
        expect(draws).toHaveLength(2);
        expect(new Set(draws).size).toBe(2);
        for (const ref of draws) expect(await f.ledger.findByAlgaId('algapay_credit_application', ref, f.scope.targetRealm))
          .toMatchObject({ external_entity_id: f.remote.get(ref)!.remoteId });
        for (const credit of credits) expect(await f.rows().where({ op_id: credit.op_id }).first()).toMatchObject({
          state: 'synced', pending_inbound: [], evidence: {
            differences: [], observed: { economics: { remainingCreditMinor: 0, openReceivablesMinor: { 'shared-invoice': 45000 } } },
          },
        });
      }
      if (scenario === 'deleted peer draw') {
        const ref = effects[1].effect_id;
        const application = f.remote.get(ref)!;
        const deletion = { externalId: application.remoteId, entityType: application.entityType,
          adjustmentReference: ref, deleted: true, syncToken: 'deleted-draw' };
        const writes = [...f.writes];
        f.remote.delete(ref);
        invoiceOpenMinor += 3000;
        f.observedAmounts.get(second.op_id)!.remainingCreditMinor += 3000;
        expect(invoiceOpenMinor).toBe(48000);
        expect(await filterAdjustmentEchoes(f.scope, [deletion])).toEqual([]);
        const unrelatedAdjustmentMinor = 3000;
        invoiceOpenMinor -= unrelatedAdjustmentMinor;
        expect(invoiceOpenMinor).toBe(45000);
        const held = { state: 'review', reason: 'accounting_peer_credit_unverified', evidence: {
          differences: [], expected: { peerCreditActivity: [expect.objectContaining({
            operationId: second.op_id, reference: ref, remoteId: null, uncertain: true,
          })] },
        } };
        const statusBeforeRepair = await f.state(first);
        await f.run(db, provider);
        expect.soft(statusBeforeRepair).toMatchObject({ ...held, outstandingDraws: [
          { reference: ref, outstandingMinor: '3000', expected: 45000, observed: 45000 },
        ] });
        expect(await f.rows().where({ op_id: first.op_id }).first()).toMatchObject(held);
        expect(await db('workflow_tasks').where({ tenant: f.tenant, status: 'pending' })
          .whereRaw("context_data->>'entity_id' = ?", [first.op_id]).first()).toMatchObject({
          context_data: { outstandingDraws: [{ reference: ref, outstandingMinor: '3000', expected: 45000, observed: 45000 }] },
        });
        invoiceOpenMinor += unrelatedAdjustmentMinor;
        f.remote.set(ref, { ...application, version: 'restored-draw' });
        invoiceOpenMinor -= 3000;
        f.observedAmounts.get(second.op_id)!.remainingCreditMinor -= 3000;
        await concurrentlyRepair(f, provider);
        await concurrentlyRepair(f, provider);
        for (const credit of credits) expect(await f.state(credit)).toMatchObject({ state: 'synced' });
        expect(f.writes).toEqual(writes);
      }
      expect(await new WorkflowTaskSyncExceptionService(db, f.tenant).countOpen(f.scope.targetRealm))
        .toBe(scenario === 'unexplained balance' ? 2 : 0);
      expect(await reconciliationPostingSnapshot(f.tenant)).toEqual(snapshot);
    }, 60_000);

  it.each([
    ['draw', 'verified'], ['restore', 'verified'], ['draw', 'wrong-amount'], ['restore', 'wrong-link'],
    ['draw', 'tokenless'], ['restore', 'tokenless'],
  ] as const)('T025 revalidates a mapped application before a %s (%s)', async (next, proof) => {
    const f = await reconciliationFixture('split');
    const [, credit] = f.operations;
    const accepted = new Map<string, AdjustmentAccountingStepRequest>();
    const economics = f.observedAmounts.get(credit.op_id)!;
    let checkedAmount = 2000;
    let checkedInvoice = 'next-invoice';
    const provider: AdjustmentAccountingProvider = {
      ...f.provider,
      write: async (request, evidence) => {
        await f.provider.write(request, evidence);
        accepted.set(request.reference, request);
        if (request.step === 'credit_restoration') {
          economics.remainingCreditMinor += request.amountMinor!;
          economics.openReceivablesMinor[request.prerequisiteIds.invoice] += request.amountMinor!;
        }
      },
      observe: async request => {
        for (const step of request.steps.filter(step => step.step === 'credit_application')) {
          const actual = accepted.get(step.reference);
          if (!actual || step.amountMinor !== actual.amountMinor || !isDeepStrictEqual(step.prerequisiteIds, actual.prerequisiteIds) ||
            (actual.amountMinor === 2000 && (step.amountMinor !== checkedAmount || step.prerequisiteIds.invoice !== checkedInvoice))) return;
        }
        return f.provider.observe(request);
      },
    };
    await f.run(db, provider);
    const target = await drawReconciliationCredit(f, 2000);
    await f.map('invoice', target, 'next-invoice');
    economics.openReceivablesMinor['next-invoice'] = 50000;
    await f.run(db, provider);
    expect(await f.state(credit)).toMatchObject({ state: 'synced' });
    const first = [...accepted.values()].find(step => step.step === 'credit_application')!;
    const current = { ...f.remote.get(first.reference)!, version: '2' };
    f.remote.set(first.reference, current);
    const change = {
      entityType: current.entityType, externalId: current.remoteId, deleted: false,
      adjustmentReference: current.reference,
    } satisfies AccountingExternalChange;
    if (proof === 'tokenless') expect(await filterAdjustmentEchoes(f.scope, [change])).toEqual([]);
    expect(await filterAdjustmentEchoes(f.scope, [{ ...change, syncToken: current.version }])).toEqual([]);
    const inbound = (proof === 'tokenless' ? [null, current.version] : [current.version])
      .map(version => ({ id: current.remoteId, version }));
    const row = () => f.rows().where({ op_id: credit.op_id }).first();
    expect(await row()).toMatchObject({ state: 'review', pending_inbound: inbound });
    if (next === 'draw') {
      await runWithTenant(f.tenant, () => applyCreditToInvoiceInternal(f.tenant, f.user, f.clientId, target, 3000));
    } else {
      await db.transaction(trx => reverseCreditApplicationsForInvoice(trx, f.tenant, target, null, 'fixture'));
    }
    if (proof === 'wrong-amount') checkedAmount--;
    if (proof === 'wrong-link') checkedInvoice = 'original-invoice';
    const snapshot = async () => ({
      invoices: await db('invoices').where({ tenant: f.tenant }).orderBy('invoice_id'),
      payments: await f.payments(), credits: await f.credits(), commands: await f.cashCommands(),
      allocations: await db('credit_allocations').where({ tenant: f.tenant }).orderBy('allocation_id'),
    });
    const before = await snapshot();
    const writes = f.writes.length;
    for (let pass = 0; pass < 2; pass++) await Promise.all([f.run(db, provider), f.run(db, provider)]);
    const verified = proof === 'verified' || proof === 'tokenless';
    expect(f.writes).toHaveLength(writes + Number(verified));
    const rows = await db('algapay_accounting_steps').where({ tenant: f.tenant, op_id: credit.op_id });
    expect(rows).toHaveLength(verified ? 3 : 2);
    if (verified) expect(rows).toEqual(expect.arrayContaining([expect.objectContaining({
      step: next === 'draw' ? 'credit_application' : 'credit_restoration',
      remote_id: f.remote.get(f.writes.at(-1)!)!.remoteId,
    })]));
    expect(await f.ledger.findByAlgaId('algapay_credit_application', first.effectId, f.scope.targetRealm))
      .toMatchObject({ external_entity_id: current.remoteId, metadata: { syncToken: verified ? '2' : '1' } });
    expect(await row()).toMatchObject({
      state: verified ? 'synced' : 'review', pending_inbound: verified ? [] : inbound,
    });
    const journal = (kind: string) => db('algapay_accounting_evidence').where({ tenant: f.tenant, op_id: credit.op_id, kind });
    const reviews = await journal('inbound_review');
    expect(reviews).toHaveLength(inbound.length);
    expect(reviews).toEqual(expect.arrayContaining(inbound.map(remote => expect.objectContaining({
      evidence: expect.objectContaining({ remote: expect.objectContaining(remote) }),
    }))));
    expect(await journal('inbound_identity_verified')).toMatchObject(verified ? [{
      evidence: { records: expect.arrayContaining([current]), inbound },
    }] : []);
    expect(await new WorkflowTaskSyncExceptionService(db, f.tenant).countOpen(f.scope.targetRealm)).toBe(verified ? 0 : 1);
    expect(await snapshot()).toEqual(before);
    const remaining = !verified ? 3000 : next === 'draw' ? 0 : 5000;
    expect(economics).toMatchObject({
      effectMinor: 5000, cashMovementMinor: 0, taxReductionMinor: 500, revenueReductionMinor: 4500,
      remainingCreditMinor: remaining, openReceivablesMinor: { 'original-invoice': 0, 'next-invoice': 45000 + remaining },
    });
    if (verified) expect(await f.state(credit)).toMatchObject({ evidence: { differences: [], observed: { economics } } });
    captureReconciliationEvidence({ scenario: 'mapped payment application', next, proof, dependentWrites: f.writes.length - writes,
      inboundVersions: inbound.map(issue => issue.version), finalState: (await row()).state,
      providerEconomics: economics, localPostingUnchanged: true });
  }, 60_000);

  it.each(['all', 'partial'] as const)('T025 repairs multiple disputed references with %s ownership proof', async proof => {
    const f = await reconciliationFixture('split', 'xero');
    const [cash, credit] = f.operations;
    await f.run();
    const note = f.remote.get(credit.algapay_effect_id!)!;
    const references = [cash.algapay_effect_id!, 'cash-note-refund:' + cash.algapay_effect_id];
    const change = { entityType: note.entityType, externalId: note.remoteId, deleted: false } as const;
    for (const [index, reference] of references.entries()) {
      expect(await filterAdjustmentEchoes(f.scope, [{ ...change, syncToken: 'disputed-' + index,
        adjustmentReference: reference }])).toEqual([]);
    }
    const corrected = { ...note, version: 'corrected' };
    f.remote.set(note.reference, corrected);
    expect(await filterAdjustmentEchoes(f.scope, [{
      ...change, syncToken: corrected.version, adjustmentReference: note.reference,
    }])).toEqual([]);
    const target = await drawReconciliationCredit(f);
    await f.map('invoice', target, 'next-invoice');
    const economics = f.observedAmounts.get(credit.op_id)!;
    economics.openReceivablesMinor['next-invoice'] = 50000;
    const snapshot = async () => ({
      payments: await f.payments(), credits: await f.credits(), commands: await f.cashCommands(),
      allocations: await db('credit_allocations').where({ tenant: f.tenant }).orderBy('allocation_id'),
      invoices: await db('invoices').where({ tenant: f.tenant }).orderBy('invoice_id'),
    });
    const before = await snapshot();
    const writes = [...f.writes];
    const row = (op: AccountingSyncOperation) => f.rows().where({ op_id: op.op_id }).first();
    const mapped = () => f.ledger.findByAlgaId('algapay_adjustment_effect', note.effectId, f.scope.targetRealm);
    const exceptions = new WorkflowTaskSyncExceptionService(db, f.tenant);
    if (proof === 'partial') {
      const incomplete: AdjustmentAccountingProvider = {
        ...f.provider,
        lookup: request => request.reference === references[1]
          ? Promise.resolve({ kind: 'unavailable' }) : f.provider.lookup(request),
      };
      await Promise.all([f.run(db, incomplete), f.run(db, incomplete)]);
      expect(f.writes).toEqual(writes);
      expect(await mapped()).toMatchObject({ metadata: { syncToken: note.version } });
      for (const owner of [cash, credit]) expect(await row(owner)).toMatchObject({
        state: 'review', pending_inbound: owner === cash ? [{ reference: references[1] }] :
          [{ reference: references[1] }, { reference: note.reference, version: corrected.version }],
      });
      expect(await exceptions.countOpen(f.scope.targetRealm)).toBe(2);
      expect(await db('algapay_accounting_evidence').where({
        tenant: f.tenant, op_id: credit.op_id, kind: 'inbound_ownership_verified',
      })).toMatchObject([{ evidence: {
        inbound: [{ reference: references[0], version: 'disputed-0' }],
        mapped: { kind: 'found', record: corrected },
        reference: { kind: 'found', record: f.remote.get(references[0]) },
      } }]);
      expect(await snapshot()).toEqual(before);
    }
    // Reuse the existing correction after the remaining reference lookup recovers.
    for (let pass = 0; pass < 2; pass++) await Promise.all([f.run(), f.run()]);
    expect(f.writes).toHaveLength(writes.length + 1);
    const draw = f.remote.get(f.writes.at(-1)!)!;
    expect(draw.step).toBe('credit_application');
    expect(await f.ledger.findByAlgaId('algapay_credit_application', draw.effectId, f.scope.targetRealm))
      .toMatchObject({ external_entity_id: draw.remoteId });
    expect(await mapped()).toMatchObject({ external_entity_id: note.remoteId, metadata: { syncToken: corrected.version } });
    for (const owner of [cash, credit]) {
      expect(await row(owner)).toMatchObject({ state: 'synced', pending_inbound: [] });
      const journal = await db('algapay_accounting_evidence').where({ tenant: f.tenant, op_id: owner.op_id, kind: 'inbound_ownership_verified' });
      expect(journal).toHaveLength(2);
      for (const reference of references) expect(journal).toEqual(expect.arrayContaining([expect.objectContaining({
        evidence: expect.objectContaining({
          inbound: expect.arrayContaining([expect.objectContaining({ reference })]),
          mapped: { kind: 'found', record: corrected },
          reference: { kind: 'found', record: f.remote.get(reference) },
        }),
      })]));
    }
    expect(await exceptions.countOpen(f.scope.targetRealm)).toBe(0);
    expect(await snapshot()).toEqual(before);
    expect(await f.state(credit)).toMatchObject({ evidence: { differences: [], observed: { economics: {
      effectMinor: 5000, remainingCreditMinor: 0, openReceivablesMinor: { 'original-invoice': 0, 'next-invoice': 45000 },
    } } } });
    captureReconciliationEvidence({ scenario: 'multiple disputed references', proof, references: references.length,
      dependentWrites: f.writes.length - writes.length, providerEconomics: economics, localPostingUnchanged: true });
  }, 60_000);

  it('T025 resumes only the second cash step and requires definitive lookup and destination identity', async () => {
    const f = await reconciliationFixture('split', 'xero');
    const [cash] = f.operations;
    const attempts: string[] = [];
    let lookupKind: 'ambiguous' | 'unavailable' | 'conflict' | 'absent' = 'ambiguous';
    let conflictIdentity: 'adapterType' | 'organisationId' | 'tenantId' | undefined;
    const provider: AdjustmentAccountingProvider = {
      ...f.provider,
      lookup: request => request.step !== 'cash_note_refund' ? f.provider.lookup(request) : conflictIdentity
        ? Promise.resolve({ kind: 'found', record: {
          ...f.recordFor(request), binding: { ...request.binding, [conflictIdentity]: 'foreign' },
        } })
        : lookupKind !== 'absent' ? Promise.resolve({ kind: lookupKind }) : f.provider.lookup(request),
      write: async request => {
        attempts.push(request.step);
        await f.provider.write(request);
      },
    };
    for (const kind of ['ambiguous', 'unavailable', 'conflict'] as const) {
      lookupKind = kind;
      await f.run(db, provider);
      expect(await f.state(cash)).toMatchObject({ state: 'review', reason: `accounting_lookup_${kind}` });
    }
    for (const field of ['adapterType', 'organisationId', 'tenantId'] as const) {
      conflictIdentity = field;
      await f.run(db, provider);
      expect(await f.state(cash)).toMatchObject({ state: 'review', reason: 'provider_record_identity_conflict' });
    }
    expect(attempts).toEqual(['correction', 'correction']);
    await f.run(db, {
      ...provider, lookup: request => request.step !== 'cash_note_refund' ? f.provider.lookup(request) : Promise.resolve({
        kind: 'absent', step: request.step, effectId: request.effectId, reference: request.reference,
        binding: { ...request.binding, organisationId: 'foreign' },
      }),
    });
    expect(await f.state(cash)).toMatchObject({ state: 'review', reason: 'accounting_lookup_conflict' });
    expect(attempts).toHaveLength(2);
    conflictIdentity = undefined;
    lookupKind = 'absent';
    await f.run(db, { ...provider, supportsStep: step => step !== 'cash_note_refund' });
    expect(await f.state(cash)).toMatchObject({ state: 'blocked', reason: 'unsupported_accounting_step' });
    await f.run(db, provider);
    expect(attempts).toEqual(['correction', 'correction', 'cash_note_refund']);
    expect(await f.state(cash)).toMatchObject({ state: 'synced' });
    await f.run(db, provider);
    expect(attempts).toHaveLength(3);
  }, 60_000);

  it.each(['absent', 'accepted'] as const)('T025 verifies an updated mapped cash note with a refund %s', async refund => {
    const f = await reconciliationFixture('split', 'xero');
    const cash = f.operations.find(op => op.operation === 'algapay_cash_correction')!;
    const cashRef = cash.algapay_effect_id!;
    const refundRef = `cash-note-refund:${cashRef}`;
    const cashRow = () => f.rows().where({ op_id: cash.op_id }).first();
    const snapshot = async () => ({
      invoice: await f.invoice(), payments: await f.payments(), credits: await f.credits(), commands: await f.cashCommands(),
      allocations: await db('credit_allocations').where({ tenant: f.tenant }).orderBy('allocation_id'),
      effects: await db('algapay_adjustment_effects').where({ tenant: f.tenant }).orderBy('effect_id'),
    });
    const before = await snapshot();
    let lookupUnavailable = refund === 'absent';
    const provider: AdjustmentAccountingProvider = {
      ...f.provider,
      lookup: async request => request.reference === refundRef && lookupUnavailable
        ? { kind: 'unavailable' } : f.provider.lookup(request),
      write: async (request, credit) => {
        await f.provider.write(request, credit);
        if (request.reference === refundRef && refund === 'accepted') {
          lookupUnavailable = true;
          throw new Error('Lost the response after the accounting refund was accepted');
        }
      },
      observe: async request => {
        const observed = await f.provider.observe(request);
        if (!observed || request.binding.operationId !== cash.op_id ||
          request.steps.some(step => step.step === 'cash_note_refund')) return observed;
        return { ...observed, economics: { ...observed.economics, cashMovementMinor: 0, remainingCreditMinor: 10000 } };
      },
    };
    await f.run(db, provider);
    const note = f.remote.get(cashRef)!;
    const noteMapping = () => f.ledger.findByAlgaId('algapay_adjustment_effect', cashRef, f.scope.targetRealm);
    const originalMapping = await noteMapping();
    expect(originalMapping).toMatchObject({ external_entity_id: note.remoteId, metadata: { syncToken: note.version } });
    expect(await f.ledger.findByAlgaId('algapay_cash_note_refund', cashRef, f.scope.targetRealm)).toBeUndefined();
    const updated = { ...note, version: 'updated-note' };
    f.remote.set(cashRef, updated);
    const change = { entityType: note.entityType, externalId: note.remoteId, deleted: false,
      syncToken: updated.version, adjustmentReference: note.reference } satisfies AccountingExternalChange;
    await updateAccountingSyncSettings(db, f.tenant, { autoSyncEnabled: true });
    const adapter = {
      type: f.scope.adapterType, capabilities: () => ({ supportsChangePolling: true }),
      fetchChanges: async () => ({ changes: [change], fetchedAt: '2026-12-30T00:10:00.000Z', truncated: false }),
      adjustmentAccounting: async () => provider,
    } as unknown as AccountingExportAdapter;
    expect(await runAccountingSyncCycle({ ...f.scope, adapter, force: true })).toMatchObject({
      status: 'succeeded', stats: { paymentsApplied: 0, paymentsReversed: 0 },
    });
    expect(await cashRow()).toMatchObject({
      state: 'review', reason: 'accounting_lookup_unavailable',
      pending_inbound: [{ id: note.remoteId, previouslyVerifiedVersion: note.version, version: updated.version }],
    });
    const originalWrites = [...f.writes];
    expect(originalWrites.filter(ref => ref === refundRef)).toHaveLength(refund === 'accepted' ? 1 : 0);
    expect(await snapshot()).toEqual(before);

    lookupUnavailable = false;
    if (refund === 'absent') {
      for (const invalid of ['missing', 'binding', 'amount', 'reference'] as const) {
        await f.run(db, {
          ...provider,
          observe: async request => {
            const evidence = await provider.observe(request);
            if (!evidence || request.binding.operationId !== cash.op_id) return evidence;
            switch (invalid) {
              case 'missing': return undefined;
              case 'binding': return { ...evidence, binding: { ...evidence.binding, organisationId: 'foreign' } };
              case 'amount': return { ...evidence, economics: { ...evidence.economics, effectMinor: 9999 } };
              case 'reference': return { ...evidence, records: [{ ...updated, reference: refundRef }] };
            }
          },
        });
        expect(f.writes).toEqual(originalWrites);
        expect(await cashRow()).toMatchObject({ state: 'review', reason: 'unverified_inbound_blocks_accounting_write',
          pending_inbound: [{ version: updated.version }] });
        expect(await noteMapping()).toEqual(originalMapping);
      }
    }

    const exceptions = new WorkflowTaskSyncExceptionService(db, f.tenant);
    const openBefore = await exceptions.countOpen(f.scope.targetRealm);
    expect(openBefore).toBe(1);
    const economics = f.observedAmounts.get(cash.op_id)!;
    economics.cashMovementMinor = -9999;
    await Promise.all([f.run(db, provider), f.run(db, provider)]);
    expect(f.writes.filter(ref => ref === cashRef)).toHaveLength(1);
    expect(f.writes.filter(ref => ref === refundRef)).toHaveLength(1);
    expect(await f.state(cash)).toMatchObject({ state: 'review', reason: 'accounting_economics_mismatch' });
    expect(await exceptions.countOpen(f.scope.targetRealm)).toBe(1);
    if (refund === 'absent') expect(await db('algapay_accounting_evidence').where({
      tenant: f.tenant, op_id: cash.op_id, kind: 'inbound_identity_verified',
    })).toMatchObject([{ evidence: {
      inbound: [{ version: updated.version }], records: [updated],
      economics: { effectMinor: 10000, cashMovementMinor: 0, remainingCreditMinor: 10000 },
    } }]);
    economics.cashMovementMinor = -10000;
    await Promise.all([f.run(db, provider), f.run(db, provider)]);
    expect(await f.state(cash)).toMatchObject({ state: 'synced', evidence: { differences: [] } });
    expect(await cashRow()).toMatchObject({ pending_inbound: [] });
    expect(await noteMapping()).toMatchObject({ id: originalMapping!.id, external_entity_id: note.remoteId,
      metadata: { syncToken: updated.version } });
    expect(await db('algapay_accounting_steps').where({ tenant: f.tenant, op_id: cash.op_id }).orderBy('step'))
      .toMatchObject([{ step: 'cash_note_refund' }, { step: 'correction', remote_record: note }]);
    expect(await snapshot()).toEqual(before);
    const openAfter = await exceptions.countOpen(f.scope.targetRealm);
    expect(openAfter).toBe(0);
    captureReconciliationEvidence({
      scenario: 'updated mapped cash note', refund, openBefore, openAfter,
      cashNoteWrites: 1, cashRefundWrites: 1, verifiedNegativeControls: refund === 'absent'
        ? ['missing', 'binding', 'amount', 'reference'] : [],
      finalState: 'synced', mismatchState: 'review', localPostingUnchanged: true,
      cashRetainedMinor: 40000, originalDueMinor: 0, futureCreditMinor: 5000,
    });
  }, 60_000);

  it('T025 holds dependent writes when invoice and correction mappings disagree on the credit note', async () => {
    const f = await reconciliationFixture('split', 'xero');
    const [cash, credit] = f.operations;
    const cashNote = await f.map('invoice', cash.payload!.creditNoteInvoiceId as string, 'wrong-cash-note');
    const creditNote = await f.map('invoice', credit.payload!.creditNoteInvoiceId as string, 'wrong-spendable-note');
    const targetInvoiceId = await drawReconciliationCredit(f);
    await f.map('invoice', targetInvoiceId, 'next-invoice');
    const creditEconomics = f.observedAmounts.get(credit.op_id)!;
    creditEconomics.openReceivablesMinor['next-invoice'] = 50000;
    const snapshot = async () => ({
      payments: await f.payments(), credits: await f.credits(), commands: await f.cashCommands(),
      allocations: await db('credit_allocations').where({ tenant: f.tenant }).orderBy('allocation_id'),
      effects: await db('algapay_adjustment_effects').where({ tenant: f.tenant }).orderBy('effect_id'),
    });
    const before = await snapshot();
    const write = vi.fn(f.provider.write);
    const provider = { ...f.provider, write };
    const links = [[cash, cashNote], [credit, creditNote]] as const;
    const expectReviewWithoutWrites = async (reason: string) => {
      expect(write).not.toHaveBeenCalled();
      expect(await snapshot()).toEqual(before);
      for (const operation of [cash, credit]) {
        expect(await f.state(operation)).toMatchObject({ state: 'review', reason });
        expect(await db('workflow_tasks').where({ tenant: f.tenant, status: 'pending' })
          .whereRaw("context_data->>'entity_id' = ?", [operation.op_id]))
          .toMatchObject([{ context_data: { reason } }]);
      }
    };

    await f.run(db, provider);
    await expectReviewWithoutWrites('mapped_remote_record_missing');

    // The provider already has a record under each stable reference. Neither
    // that lookup nor a conflicting adjustment mapping can override the invoice link.
    for (const [operation] of links) {
      const effectId = operation.algapay_effect_id!;
      const accepted = f.recordFor({
        binding: { tenantId: f.tenant, adapterType: f.scope.adapterType, targetRealm: f.scope.targetRealm,
          organisationId: operation.target_organisation_id!, operationId: operation.op_id, sourceEffectId: effectId },
        step: 'correction', reference: effectId, effectId, source: operation.payload!, prerequisiteIds: {},
      });
      f.remote.set(effectId, accepted);
    }
    await f.run(db, provider);
    await expectReviewWithoutWrites('accounting_mapping_conflict');
    for (const [operation] of links) {
      const accepted = f.remote.get(operation.algapay_effect_id!)!;
      await f.ledger.insert({
        algaEntityType: 'algapay_adjustment_effect', algaEntityId: accepted.effectId,
        externalEntityId: accepted.remoteId, targetRealm: f.scope.targetRealm,
        metadata: { entityType: accepted.entityType, organisationId: operation.target_organisation_id,
          adjustmentReference: accepted.reference },
      });
    }
    await f.run(db, provider);
    await expectReviewWithoutWrites('adjustment_credit_note_mapping_conflict');
    await db('tenant_external_entity_mappings').where({ tenant: f.tenant, alga_entity_type: 'algapay_adjustment_effect' }).delete();

    for (const [operation, mapping] of links) {
      const remote = f.remote.get(operation.algapay_effect_id!)!;
      await db('tenant_external_entity_mappings').where({ tenant: f.tenant, id: mapping.id })
        .update({ external_entity_id: remote.remoteId });
    }
    await f.run(db, {
      ...provider,
      lookup: async request => {
        const result = await f.provider.lookup(request);
        return result.kind === 'found' ? { kind: 'found', record: {
          ...result.record, binding: { ...result.record.binding, organisationId: 'foreign-organisation' },
        } } : result;
      },
    });
    await expectReviewWithoutWrites('provider_record_identity_conflict');
    await f.run(db, provider);
    await f.run(db, provider);
    const dependents = write.mock.calls.map(([request]) => request)
      .sort((left, right) => left.step.localeCompare(right.step));
    expect(dependents).toMatchObject([
      { step: 'cash_note_refund', prerequisiteIds: { cashNote: f.remote.get(cash.algapay_effect_id!)!.remoteId } },
      { step: 'credit_application', prerequisiteIds: { creditNote: f.remote.get(credit.algapay_effect_id!)!.remoteId } },
    ]);
    for (const [operation] of links) {
      const note = f.remote.get(operation.algapay_effect_id!)!;
      expect(await f.ledger.findByAlgaId('algapay_adjustment_effect', note.effectId, f.scope.targetRealm))
        .toMatchObject({ external_entity_id: note.remoteId });
      expect(await f.state(operation)).toMatchObject({ state: 'synced', evidence: { differences: [] } });
    }
    expect(await snapshot()).toEqual(before);

    // A later relink cannot let already-completed dependent work hide drift.
    await db('tenant_external_entity_mappings').where({ tenant: f.tenant, id: cashNote.id })
      .update({ external_entity_id: 'wrong-cash-note' });
    expect(await f.state(cash)).toMatchObject({ state: 'review' });
    await f.run(db, provider);
    expect(await f.state(cash)).toMatchObject({ state: 'review', reason: 'adjustment_credit_note_mapping_conflict' });
    expect(write).toHaveBeenCalledTimes(2);
    expect(await snapshot()).toEqual(before);
    captureReconciliationEvidence({
      scenario: 'conflicting credit-note links', writesWhileConflicted: 0, verifiedDependentSteps: dependents.map(step => step.step),
      writesAfterRepairAndRelink: write.mock.calls.length, cashStateAfterConflictingRelink: (await f.state(cash))?.state,
      localPostingUnchanged: true,
    });
  }, 60_000);

  it('T025 quarantines unmatched and foreign-destination adjustment references before generic payment import', async () => {
    const f = await reconciliationFixture('repayment');
    const [operation] = f.operations;
    await f.run();
    expect(await f.state(operation)).toMatchObject({ state: 'synced' });
    const incomingScope = { ...f.scope, targetRealm: 'company-b' };
    accountingQbo.set(f.tenant, incomingScope.targetRealm);
    const { invoiceId } = await createInvoice(f.tenant, { totalAmount: 50000 });
    await f.ledger.insert({
      algaEntityType: 'invoice', algaEntityId: invoiceId, externalEntityId: 'unpaid-invoice',
      targetRealm: incomingScope.targetRealm,
    });

    const payment = (externalId: string): AccountingExternalChange => ({
      entityType: 'Payment', externalId, deleted: false, syncToken: '1',
      normalized: {
        reference: externalId, currency: 'USD', totalCents: 1000, isCreditApplication: false,
        allocations: [{ externalInvoiceId: 'unpaid-invoice', amountCents: 1000 }],
      },
    });
    const unknown = { ...payment('unknown-adjustment'), adjustmentReference: randomUUID() };
    const foreign = { ...payment('foreign-adjustment'), adjustmentReference: operation.algapay_effect_id! };
    const wrongOrganisation = payment('wrong-organisation');
    await f.ledger.insert({
      algaEntityType: 'algapay_adjustment_effect', algaEntityId: randomUUID(),
      externalEntityId: wrongOrganisation.externalId, targetRealm: incomingScope.targetRealm,
      metadata: { organisationId: 'foreign-organisation', entityType: 'Payment', syncToken: '1' },
    });
    const ordinary = payment('ordinary-payment');
    const changes = [unknown, foreign, wrongOrganisation, ordinary];
    const adapter = {
      type: incomingScope.adapterType, capabilities: () => ({ supportsChangePolling: true }),
      fetchChanges: async () => ({ changes, fetchedAt: host.clock.now().toISOString(), truncated: false }),
      adjustmentAccounting: async () => f.provider,
    } as unknown as AccountingExportAdapter;
    const snapshot = async () => ({
      original: await f.payments(), credits: await f.credits(), commands: await f.cashCommands(),
      allocations: await db('credit_allocations').where({ tenant: f.tenant }).orderBy('allocation_id'),
    });
    const original = await snapshot();
    const writes = [...f.writes];

    // Exercise exception dedupe with overlapping imports and then use the real
    // inbound cycle, where an ordinary payment on the same invoice must post.
    const filtered = await Promise.all([filterAdjustmentEchoes(incomingScope, changes), filterAdjustmentEchoes(incomingScope, changes)]);
    expect(filtered).toEqual([[ordinary], [ordinary]]);
    expect(await runAccountingSyncCycle({ ...incomingScope, adapter, force: true }))
      .toMatchObject({ status: 'succeeded', stats: { paymentsApplied: 1, paymentsReversed: 0 } });
    expect(await db('invoice_payments').where({ tenant: f.tenant, invoice_id: invoiceId }))
      .toMatchObject([{ reference_number: ordinary.externalId }]);
    const exceptions = await db('workflow_tasks').where({ tenant: f.tenant, status: 'pending' })
      .whereRaw("context_data->>'entity_type' = ?", ['algapay_adjustment_inbound'])
      .orderByRaw("context_data->'remote'->>'id'");
    expect(exceptions).toMatchObject([
      { context_data: {
        realm: 'company-b', observedOrganisation: 'company-b', reason: 'inbound_adjustment_destination_conflict',
        adjustmentReference: foreign.adjustmentReference, remote: { id: foreign.externalId },
      } },
      { context_data: {
        realm: 'company-b', observedOrganisation: 'company-b', reason: 'inbound_adjustment_reference_unmatched',
        adjustmentReference: unknown.adjustmentReference, remote: { id: unknown.externalId },
      } },
      { context_data: {
        realm: 'company-b', observedOrganisation: 'company-b', reason: 'inbound_adjustment_destination_conflict',
        adjustmentReference: null, remote: { id: wrongOrganisation.externalId },
      } },
    ]);
    const inputMappings = await db('tenant_external_entity_mappings').where({ tenant: f.tenant })
      .whereIn('external_entity_id', [unknown.externalId, foreign.externalId]);
    expect(inputMappings).toEqual([]);
    expect(await snapshot()).toEqual(original);
    expect(f.writes).toEqual(writes);
    expect(await f.rows().where({ op_id: operation.op_id }).first()).toMatchObject({ state: 'synced', pending_inbound: [] });
  }, 60_000);

  it.each([false, true])('T025 manually settles an orphan inbox observation (unrelated=%s)', async retainUnrelated => {
    const f = await reconciliationFixture('repayment');
    const [op] = f.operations;
    await f.run();
    const remote = f.remote.get(op.algapay_effect_id!)!;
    const mapping = (id: string) => db('tenant_external_entity_mappings')
      .where({ tenant: f.tenant, alga_entity_type: 'algapay_adjustment_effect', alga_entity_id: id });
    const orphanId = randomUUID();
    expect(await mapping(remote.effectId).update({ alga_entity_id: orphanId })).toBe(1);
    f.remote.set(remote.reference, { ...remote, version: 'edited' });
    const change = { entityType: remote.entityType, externalId: remote.remoteId, deleted: false, syncToken: 'edited' };
    expect(await filterAdjustmentEchoes(f.scope, [change])).toEqual([]);
    const unrelated = { reference: randomUUID(), version: 'unrelated' };
    if (retainUnrelated) expect(await filterAdjustmentEchoes(f.scope, [
      { ...change, adjustmentReference: unrelated.reference, syncToken: unrelated.version },
    ])).toEqual([]);
    const exceptions = new WorkflowTaskSyncExceptionService(db, f.tenant);
    expect(await exceptions.countOpen(f.scope.targetRealm)).toBe(2);
    expect(await mapping(orphanId).update({ alga_entity_id: remote.effectId })).toBe(1);
    await f.grantRecovery();
    const [permission] = await db('permissions').insert({
      tenant: f.tenant, resource: 'accounting_integrations', action: 'remote_mutate', msp: true,
    }).returning('permission_id');
    await db('role_permissions').insert({ tenant: f.tenant, role_id: f.roleId, permission_id: permission.permission_id });
    const { revision } = await f.rows().first();
    const input = { operationId: op.op_id, revision, reason: 'Verified restored mapping', reference: remote.remoteId };
    const registry = vi.spyOn(AccountingAdapterRegistry, 'createDefault').mockResolvedValue({
      get: () => ({ adjustmentAccounting: async () => f.provider }),
    } as unknown as AccountingAdapterRegistry);
    try {
      expect(await runWithApiKeyUser(f.user, () => manuallyReconcileAlgaPayAccountingAction(input)))
        .toMatchObject({ status: 'manually_reconciled' });
    } finally {
      registry.mockRestore();
    }
    expect(await f.rows().first()).toMatchObject({ state: 'manually_reconciled', pending_inbound: [],
      manual_resolution: { reason: input.reason, operator: f.user.user_id, reference: input.reference } });
    expect(await exceptions.countOpen(f.scope.targetRealm)).toBe(retainUnrelated ? 1 : 0);
    expect(await db('workflow_tasks').where({ tenant: f.tenant })
      .whereRaw("context_data->>'entity_type' = ?", ['algapay_adjustment_inbound'])).toMatchObject([{
      status: retainUnrelated ? 'pending' : 'completed',
      context_data: { unresolved_observations: retainUnrelated ? [{ remote: unrelated }] : [],
        resolution_evidence: [{ observations: [{ remote: { id: remote.remoteId, version: 'edited' } }] }] },
    }]);
  }, 60_000);

  it('T025 verifies repayment without changing revenue or tax and reopens an evidence-based resolution', async () => {
    const f = await reconciliationFixture('repayment');
    const [op] = f.operations;
    await f.run(db, null);
    expect(await f.state(op)).toMatchObject({ state: 'blocked', reason: 'unsupported_adjustment_accounting' });
    await f.run();
    expect(await f.state(op)).toMatchObject({ state: 'synced', evidence: { expected: { economics: {
      effectMinor: 7500, cashMovementMinor: -7500, taxReductionMinor: 0, revenueReductionMinor: 0,
      remainingCreditMinor: 0, openReceivablesMinor: { 'original-invoice': 7500 },
    } } } });

    const baseline = f.observedAmounts.get(op.op_id)!;
    for (const field of ['cashMovementMinor', 'taxReductionMinor', 'revenueReductionMinor', 'remainingCreditMinor'] as const) {
      f.observedAmounts.set(op.op_id, { ...baseline, [field]: baseline[field] + 1 });
      await f.run();
      expect(await f.state(op)).toMatchObject({ state: 'review', evidence: { differences: [{ field, deltaMinor: '1' }] } });
    }
    f.observedAmounts.set(op.op_id, { ...baseline, openReceivablesMinor: { 'original-invoice': 7499 } });
    await Promise.all([f.run(), f.run()]);
    const [remote] = [...f.remote.values()];
    const exceptions = () => db('workflow_tasks').where({ tenant: f.tenant })
      .whereRaw("context_data->>'entity_id' = ?", [op.op_id]);
    expect(await exceptions().where({ status: 'pending' })).toHaveLength(1);
    const { revision } = await f.rows().first();
    const request = { operationId: op.op_id, revision, reason: 'Confirmed one cent adjustment with finance', reference: remote.remoteId };
    const registry = vi.spyOn(AccountingAdapterRegistry, 'createDefault').mockResolvedValue({
      get: () => ({ adjustmentAccounting: async () => f.provider }),
    } as unknown as AccountingAdapterRegistry);
    const close = (input = request, user = f.user) =>
      runWithApiKeyUser(user, () => manuallyReconcileAlgaPayAccountingAction(input));
    try {
      expect(await close()).toEqual({ status: 'rejected' });
      await f.grantRecovery();
      const [permission] = await db('permissions').insert({
        tenant: f.tenant, resource: 'accounting_integrations', action: 'remote_mutate', msp: true,
      }).returning('permission_id');
      await db('role_permissions').insert({ tenant: f.tenant, role_id: f.roleId, permission_id: permission.permission_id });
      expect(await close({ ...request, reason: ' ' })).toEqual({ status: 'rejected' });
      expect(await close({ ...request, reference: 'unrelated-reference' })).toEqual({ status: 'rejected' });
      expect(await close(request, { ...f.user, user_type: 'client' })).toEqual({ status: 'rejected' });
      admission.enabled = false;
      expect(await close()).toEqual({ status: 'rejected' });
      admission.enabled = true;
      const responses = await Promise.all([close(), close()]);
      expect(responses.map(response => response.status).sort()).toEqual(['manually_reconciled', 'rejected']);
    } finally {
      registry.mockRestore();
    }
    expect(await f.state(op)).toMatchObject({ state: 'manually_reconciled', manual_resolution: {
      operator: f.user.user_id, reason: request.reason, reference: request.reference, at: expect.any(String),
      verification: { observed: { records: [remote] },
        differences: [{ field: 'openReceivablesMinor.original-invoice', deltaMinor: '-1' }] },
    } });
    await f.run();
    expect(await f.state(op)).toMatchObject({ state: 'manually_reconciled' });
    const echo = { entityType: remote.entityType, externalId: remote.remoteId, deleted: false, syncToken: '1' };
    expect(await filterAdjustmentEchoes(f.scope, [echo])).toEqual([]);
    expect(await filterAdjustmentEchoes(f.scope, [{ ...echo, syncToken: '2' }, { ...echo, deleted: true }])).toEqual([]);
    expect(await f.state(op)).toMatchObject({ state: 'review' });
    await f.run();
    expect(await f.state(op)).toMatchObject({ state: 'review', reason: 'provider_observation_not_confirmed' });
    f.remote.set(remote.reference, { ...remote, version: '3' });
    f.observedAmounts.set(op.op_id, { ...baseline, openReceivablesMinor: { 'original-invoice': 7498 } });
    await f.run();
    expect(await f.state(op)).toMatchObject({ state: 'review', reason: 'manual_reconciliation_diverged',
      evidence: { differences: [{ field: 'openReceivablesMinor.original-invoice', deltaMinor: '-2' }] } });
    expect(await db('algapay_accounting_evidence').where({ tenant: f.tenant, op_id: op.op_id, kind: 'manual_resolution' }))
      .toHaveLength(1);
    expect(await exceptions().where({ status: 'pending' })).toHaveLength(1);
    expect(await exceptions().where({ status: 'completed' })).toHaveLength(2);
    captureReconciliationEvidence({
      scenario: 'manual evidence and admission', unauthorized: 'rejected', invalidReason: 'rejected',
      unrelatedReference: 'rejected', client: 'rejected', admissionClosed: 'rejected', authorized: 'manually_reconciled',
      firstDifferenceMinor: -1, reopenedDifferenceMinor: -2, finalState: (await f.state(op))?.state,
      accountingWrites: f.writes.length, retainedManualResolutionEvents: 1,
    });
  }, 60_000);

  it.each(['attested', 'unreferenced'] as const)(
    'T025 keeps a settled deletion replay flagged after a manual closure (%s)', async replayed => {
      const f = await reconciliationFixture('repayment');
      const [op] = f.operations;
      await f.run();
      const [remote] = [...f.remote.values()];
      const baseline = f.observedAmounts.get(op.op_id)!;
      const unreferenced = { entityType: remote.entityType, externalId: remote.remoteId, deleted: true, syncToken: '2' };
      const attested = { ...unreferenced, adjustmentReference: remote.reference };
      await filterAdjustmentEchoes(f.scope, [attested]);
      f.remote.set(remote.reference, { ...remote, version: '3' });
      await f.run();
      expect(await f.state(op)).toMatchObject({ state: 'synced' });

      // Close an unrelated one cent difference after the deletion has settled.
      f.observedAmounts.set(op.op_id, { ...baseline, openReceivablesMinor: { 'original-invoice': 7499 } });
      await f.run();
      await f.grantRecovery();
      const [permission] = await db('permissions').insert({
        tenant: f.tenant, resource: 'accounting_integrations', action: 'remote_mutate', msp: true,
      }).returning('permission_id');
      await db('role_permissions').insert({ tenant: f.tenant, role_id: f.roleId, permission_id: permission.permission_id });
      const { revision } = await f.rows().first();
      const registry = vi.spyOn(AccountingAdapterRegistry, 'createDefault').mockResolvedValue({
        get: () => ({ adjustmentAccounting: async () => f.provider }),
      } as unknown as AccountingAdapterRegistry);
      try {
        expect(await runWithApiKeyUser(f.user, () => manuallyReconcileAlgaPayAccountingAction({
          operationId: op.op_id, revision, reason: 'Confirmed one cent adjustment with finance', reference: remote.remoteId,
        }))).toEqual({ status: 'manually_reconciled' });
      } finally {
        registry.mockRestore();
      }
      const before = await reconciliationPostingSnapshot(f.tenant);
      const writes = [...f.writes];

      await filterAdjustmentEchoes(f.scope, [replayed === 'attested' ? attested : unreferenced]);
      await concurrentlyRepair(f, f.provider);
      const held = { state: 'review', reason: 'provider_observation_not_confirmed' };
      expect(await f.rows().first()).toMatchObject({ ...held, pending_inbound: [
        { deleted: true, version: '2', previouslyVerifiedVersion: '1' },
      ] });
      expect(await f.state(op)).toMatchObject(held);
      expect(await db('workflow_tasks').where({ tenant: f.tenant, status: 'pending' })
        .whereRaw("context_data->>'entity_id' = ?", [op.op_id])).toHaveLength(1);
      expect(f.writes).toEqual(writes);
      expect(await reconciliationPostingSnapshot(f.tenant)).toEqual(before);
    }, 60_000);

  it('keeps distinct partial refunds on one source and enforces tenant and destination constraints', async () => {
    const f = await adjustmentFixture(50000, 10000, 'refund', false, 'qbo');
    const first = await f.providerRefund();
    await f.ack(first);
    await f.engine.pollEvents(f.tenant, f.connectionId);
    const [prior] = await adjustmentAccounting(f.tenant);
    const second = await f.seedAdjustment(2500);
    const nextRefund = await f.providerRefund({ refundAmount: 2500, idempotencyKey: second.leg.leg_id });
    await db('algapay_command_outbox').where({ tenant: f.tenant, command_id: second.command.command_id }).update({
      status: 'succeeded', payload: { ...second.payload, remote_refund_id: nextRefund.refund_id,
        remote_transaction_id: nextRefund.transaction_id, remote_allocation_id: nextRefund.allocation_id,
        remote_external_reference: nextRefund.external_reference, remote_request_id: nextRefund.request_id },
    });
    await f.engine.pollEvents(f.tenant, f.connectionId);
    const ops = await adjustmentAccounting(f.tenant);
    expect(ops).toHaveLength(2);
    expect(ops).toContainEqual(prior);
    expect(ops.map(op => op.payload.legId)).toContain(second.leg.leg_id);
    expect(ops.every(op => op.payload.source.paymentId === f.source.payment_id)).toBe(true);

    await expect(db('accounting_sync_operations').where({ tenant: f.tenant, op_id: prior.op_id })
      .update({ target_realm: 'company-b', target_organisation_id: 'company-b' }))
      .rejects.toMatchObject({ code: '23514', constraint: expect.stringMatching(/^accounting_sync_algapay_binding_immutable/) });
    const otherTenant = await createTenant(db, 'Unrelated accounting tenant');
    await expect(db('accounting_sync_operations').insert({ ...prior, tenant: otherTenant }))
      .rejects.toMatchObject({ code: '23503', constraint: expect.stringMatching(/^accounting_sync_algapay_effect_fk/) });
    expect(await adjustmentAccounting(otherTenant)).toHaveLength(0);
  }, 30_000);

  async function standaloneCreditFixture(accounting?: 'qbo' | 'xero') {
    const f = await adjustmentFixture(50000, 7500, 'repayment', false, accounting);
    const {
      adjustment_id: _original, created_at: _created, ...source
    } = f.adjustment;
    const [adjustment] = await f.ledger.adjustments().insert({
      ...source, mode: 'credit', gross_minor: 5000, discounted_base_minor: 4500,
      tax_minor: 500, discount_minor: 250, cash_minor: 0, credit_minor: 5000,
      submission_key: randomUUID(),
    });
    const route = { adjustment_id: adjustment.adjustment_id, connection_id: f.connectionId };
    const [leg] = await f.ledger.legs().insert({
      ...route, billing_profile_id: f.profileId, kind: 'credit', reserved_minor: 5000,
    });
    const [attempt] = await f.ledger.attempts().insert({ ...route, leg_id: leg.leg_id, attempt_number: 1 });
    const [line] = await db('invoice_charges').where({ tenant: f.tenant, invoice_id: f.invoiceId });
    const part = { adjustment_id: adjustment.adjustment_id, gross_minor: 5000, discounted_base_minor: 4500,
      tax_minor: 500, discount_minor: 250, tax_components: [{ taxId: 'original_sales_tax', amount: 500 }],
      accounting_dimensions: { pricing: 'exclusive', revenueAccountId: 'sales' },
    };
    const [component] = await f.ledger.components().insert({
      ...part, quantity: '0.25', source_invoice_id: f.invoiceId, source_item_id: line.item_id,
    });
    await f.ledger.componentAllocations().insert({ ...part, component_id: component.component_id, leg_id: leg.leg_id });

    const request = { tenant: f.tenant, adjustmentId: adjustment.adjustment_id, legId: leg.leg_id, attemptId: attempt.attempt_id };
    return { f, adjustment, leg, attempt, request };
  }

  it.each(['disconnected EE', 'connected EE', 'credential failure', 'CE'] as const)(
    'posts caller-owned credit with the correct accounting state (%s)', async scenario => {
      const connected = scenario === 'connected EE';
      const blocked = scenario === 'credential failure';
      const community = scenario === 'CE';
      const { f, adjustment, leg, attempt, request } = await standaloneCreditFixture(
        scenario === 'disconnected EE' ? undefined : 'xero',
      );
      if (blocked) unavailableQbo.add(f.tenant);
      if (community) process.env.EDITION = 'community';
      const probe = { connectionId: f.connectionId, heldLocks: [] as number[] };
      credentialLockProbes.set(f.tenant, probe);
      try {
        const prepared = await prepareRefundCreditAccounting(f.tenant);
        expect(probe.heldLocks).toEqual(community ? [] : [0, 0]);
        const byOrigin = { tenant: f.tenant, refund_origin_leg_id: leg.leg_id };
        const operations = (conn: Knex) => conn('accounting_sync_operations').where({ tenant: f.tenant });
        const counts = (conn: Knex) => Promise.all([
          conn('invoices').where(byOrigin),
          conn('transactions').where(byOrigin),
          conn('credit_tracking').where(byOrigin),
          algapayAdjustmentTables(conn, f.tenant).effects().findMany({ leg_id: leg.leg_id }),
          algapayAdjustmentTables(conn, f.tenant).creditOrigins().findMany({ credit_origin_id: leg.leg_id }),
          operations(conn),
        ]).then(results => results.map(rows => rows.length));

        const onePosting = [1, 1, 1, 1, 1, connected || blocked ? 1 : 0];
        if (connected) {
          await expect(db.transaction(async trx => {
            await issueRefundCredit(trx, request, prepared);
            expect(await counts(trx)).toEqual(onePosting);
            throw new Error('Synthetic caller rollback');
          })).rejects.toThrow('Synthetic caller rollback');
          const rolledBack = await counts(db);
          expect(rolledBack).toEqual([0, 0, 0, 0, 0, 0]);
          expect(await f.ledger.legs().findOne({ leg_id: leg.leg_id })).toMatchObject({ state: 'reserved' });
          expect(await f.ledger.attempts().findOne({ attempt_id: attempt.attempt_id })).toMatchObject({ state: 'reserved' });
          reportS20Evidence('caller rollback', { counts: rolledBack });
        }

        const result = await db.transaction(async trx => {
          await lockTenantBilling(trx, f.tenant);
          return issueRefundCredit(trx, request, prepared);
        });
        expect(await db.transaction(trx => issueRefundCredit(trx, request, prepared))).toEqual(result);
        expect(probe.heldLocks).toEqual(community ? [] : [0, 0]);
        const posted = await counts(db);
        expect(posted).toEqual(onePosting);
        expect(await f.ledger.legs().findOne({ leg_id: leg.leg_id })).toMatchObject({ state: 'succeeded' });
        expect(await f.ledger.attempts().findOne({ attempt_id: attempt.attempt_id })).toMatchObject({ state: 'succeeded' });
        const effect = (await f.ledger.effects().findOne({ effect_id: result.effectId }))!;
        expect(effect).toMatchObject({
          effect_kind: 'credit_issuance', leg_id: leg.leg_id, attempt_id: attempt.attempt_id,
          transaction_id: result.transactionId, credit_note_invoice_id: result.creditNoteInvoiceId,
          credit_tracking_id: result.creditTrackingId,
        });
        expect(Number(effect.amount_minor)).toBe(5000);
        const note = await db('invoices').where(byOrigin).first();
        const transaction = await db('transactions').where(byOrigin).first();
        const tracking = await db('credit_tracking').where(byOrigin).first();
        expect(note).toMatchObject({
          invoice_id: result.creditNoteInvoiceId, invoice_number: expect.stringMatching(/^CM/),
          invoice_type: 'credit_note', credit_expiration_date: null, finalized_at: expect.any(Date),
        });
        expect(transaction).toMatchObject({
          transaction_id: result.transactionId, invoice_id: note.invoice_id, type: 'credit_issuance_from_negative_invoice',
        });
        expect(tracking).toMatchObject({
          credit_id: result.creditTrackingId, transaction_id: transaction.transaction_id, expiration_date: null,
        });
        expect([Number(note.total_amount), Number(transaction.amount), Number(tracking.remaining_amount)])
          .toEqual([-5000, 5000, 5000]);
        expect(await f.payments()).toEqual([f.source]);

        const [operation] = await operations(db);
        if (connected || blocked) {
          expect(operation).toMatchObject({
            tenant: f.tenant, operation: 'algapay_spendable_credit', status: 'pending', attempts: 0,
            algapay_effect_id: effect.effect_id, alga_entity_id: effect.effect_id,
            payload: {
              effectId: effect.effect_id, legId: leg.leg_id, attemptId: attempt.attempt_id,
              source: {
                invoiceId: f.invoiceId, paymentId: f.source.payment_id, allocationId: f.sourceAllocation.allocation_id,
                transactionId: adjustment.source_transaction_id, connectionId: f.connectionId,
              },
            },
          });
        }
        if (connected) {
          expect(operation).toMatchObject({
            adapter_type: 'xero', target_realm: 'connection-a', target_organisation_id: 'organisation-a',
          });
        }
        if (blocked) {
          expect(operation).toMatchObject({
            adapter_type: 'algapay_unresolved', target_realm: null, target_organisation_id: null,
            payload: { destinationPrerequisite: {
              reason: 'connection_identity_unavailable', unavailableProviders: ['quickbooks_online'],
              observedAt: expect.any(String), candidates: [{
                adapterType: 'xero', targetRealm: 'connection-a', organisationId: 'organisation-a',
              }],
            } },
          });
          await expectBlockedWorkStaysDark(f.tenant, operation);
        }
        const accounting = await db.transaction(trx => queueAdjustmentAccounting(trx, {
          adjustment, effect, kind: 'algapay_spendable_credit',
        }, prepared.connections));
        expect(accounting).toEqual(operation
          ? { status: blocked ? 'blocked' : 'queued', operationId: operation.op_id }
          : { status: 'not_configured' });
        expect(await operations(db)).toEqual(operation ? [operation] : []);
        reportS20Evidence(scenario, {
          counts: posted, numberedCreditNote: note.invoice_number, creditNoteMinor: Number(note.total_amount),
          availableCreditMinor: Number(tracking.remaining_amount), effectKind: effect.effect_kind,
          credentialReadLockCounts: probe.heldLocks, accounting: accounting.status,
          destination: operation && [operation.adapter_type, operation.target_realm, operation.target_organisation_id],
          prerequisite: operation?.payload.destinationPrerequisite?.reason,
        });
      } finally {
        process.env.EDITION = 'ee';
        credentialLockProbes.delete(f.tenant);
        unavailableQbo.delete(f.tenant);
      }
    }, 30_000,
  );

  it('rejects missing or wrong-tenant preparation before posting caller-owned credit', async () => {
    const { f, request, leg } = await standaloneCreditFixture();
    const wrongTenant = await prepareRefundCreditAccounting(randomUUID());
    await db.transaction(async trx => {
      await expect(issueRefundCredit(trx, request)).rejects.toThrow('Prepare refund credit accounting');
      await expect(issueRefundCredit(trx, request, wrongTenant)).rejects.toThrow('different tenant');
    });
    expect(await f.ledger.effects().findMany({ leg_id: leg.leg_id })).toEqual([]);
    expect(await adjustmentAccounting(f.tenant)).toEqual([]);
  }, 30_000);

  it('fulfills standalone credit with an immutable prerequisite for an ambiguous destination', async () => {
    const { f, leg, attempt, request } = await standaloneCreditFixture('qbo');
    accountingXero.set(f.tenant, { x: { connectionId: 'x', xeroTenantId: 'org-x' } });
    const probe = { connectionId: f.connectionId, heldLocks: [] as number[] };
    credentialLockProbes.set(f.tenant, probe);
    await runAdjustmentCreditWorker(db, f.tenant);
    expect(probe.heldLocks).toEqual([0, 0]);
    credentialLockProbes.delete(f.tenant);
    expect(await f.ledger.legs().findOne({ leg_id: leg.leg_id })).toMatchObject({ state: 'succeeded' });
    expect(await f.ledger.attempts().findOne({ attempt_id: attempt.attempt_id }))
      .toMatchObject({ state: 'succeeded', failure_code: null });
    const [operation] = await adjustmentAccounting(f.tenant);
    expect(operation).toMatchObject({
      operation: 'algapay_spendable_credit', adapter_type: 'algapay_unresolved',
      status: 'pending', target_realm: null, target_organisation_id: null,
      payload: {
        destinationPrerequisite: {
          reason: 'ambiguous_destination', defaultRealm: null,
          candidates: [
            { adapterType: 'quickbooks_online', targetRealm: 'company-a', organisationId: 'company-a' },
            { adapterType: 'xero', targetRealm: 'x', organisationId: 'org-x' },
          ],
        },
        availableCreditCreatedMinor: 5000, components: [{ adjustmentQuantity: '0.25' }],
      },
    });
    expect(Number((await f.credits()).find(credit => credit.refund_origin_leg_id === leg.leg_id)?.remaining_amount)).toBe(5000);
    await updateAccountingSyncSettings(db, f.tenant, { defaultRealm: 'org-x' });
    expect(await issueRefundCredit(db, request)).toMatchObject({
      creditNoteInvoiceId: operation.payload.creditNoteInvoiceId,
    });
    expect(await f.ledger.effects().findMany({ leg_id: leg.leg_id })).toHaveLength(1);
    expect(await f.payments()).toEqual([f.source]);
    await expectBlockedWorkStaysDark(f.tenant, operation);
  }, 30_000);

  async function expectBlockedWorkStaysDark(tenant: string, operation: Record<string, unknown>) {
    const providerCall = vi.fn(async () => { throw new Error('Unexpected provider call'); });
    for (const [adapterType, targetRealm] of [['quickbooks_online', 'company-a'], ['xero', 'x']]) {
      expect(await runAccountingSyncCycle({
        knex: db, tenantId: tenant, adapterType, targetRealm, force: true,
        adapter: {
          type: adapterType, capabilities: () => ({}), transform: providerCall, deliver: providerCall,
          providerOperations: providerCall, fetchChanges: providerCall,
        } as unknown as AccountingExportAdapter,
      })).toMatchObject({ status: 'succeeded', stats: { opsProcessed: 0, opsFailed: 0 } });
    }
    expect(providerCall).not.toHaveBeenCalled();
    expect(await adjustmentAccounting(tenant)).toEqual([operation]);
    reportS20Evidence('blocked accounting cycle', {
      rows: 1, status: operation.status, attempts: operation.attempts,
      providerCalls: providerCall.mock.calls.length,
    });
  }

  it.each(['ambiguous_destination', 'stale_destination'] as const)(
    'posts confirmed cash with a durable %s prerequisite', async reason => {
      const f = await adjustmentFixture(50000, 10000, 'refund', false, 'qbo');
      const defaultRealm = reason === 'stale_destination' ? 'former-company' : null;
      await updateAccountingSyncSettings(db, f.tenant, { defaultRealm });
      accountingXero.set(f.tenant, { x: { connectionId: 'x', xeroTenantId: 'org-x' } });
      const refund = await f.providerRefund();
      await f.ack(refund);
      const probe = { connectionId: f.connectionId, heldLocks: [] as number[] };
      credentialLockProbes.set(f.tenant, probe);
      if (reason === 'stale_destination') {
        await f.engine.repairFromSnapshot(f.tenant, f.connectionId);
      } else {
        await f.engine.pollEvents(f.tenant, f.connectionId);
      }
      expect(probe.heldLocks).toEqual([0, 0]);
      credentialLockProbes.delete(f.tenant);
      expect(await f.ledger.legs().findOne({ leg_id: f.leg.leg_id })).toMatchObject({ state: 'succeeded' });
      expect(await f.effects()).toHaveLength(2);
      expect(await f.payments()).toHaveLength(2);
      expect(publishedWorkflowEvents.filter(event => event.eventType === 'PAYMENT_REFUNDED')).toHaveLength(1);
      const [operation] = await adjustmentAccounting(f.tenant);
      expect(operation).toMatchObject({
        operation: 'algapay_cash_correction', adapter_type: 'algapay_unresolved',
        status: 'pending', target_realm: null, target_organisation_id: null,
        payload: {
          cash: { refundId: refund.refund_id, amountMinor: 10000 },
          consumedCorrection: { effectId: expect.any(String) },
          destinationPrerequisite: {
            reason, defaultRealm,
            candidates: [
              { adapterType: 'quickbooks_online', targetRealm: 'company-a', organisationId: 'company-a' },
              { adapterType: 'xero', targetRealm: 'x', organisationId: 'org-x' },
            ],
          },
        },
      });
      await updateAccountingSyncSettings(db, f.tenant, { defaultRealm: 'org-x' });
      await f.engine.repairFromSnapshot(f.tenant, f.connectionId);
      expect(await f.deliver(refund)).toMatchObject({ status: 'applied' });
      expect(await f.effects()).toHaveLength(2);
      expect(await f.cashCommands()).toHaveLength(1);
      expect(publishedWorkflowEvents.filter(event => event.eventType === 'PAYMENT_REFUNDED')).toHaveLength(1);
      await expectBlockedWorkStaysDark(f.tenant, operation);
    }, 30_000,
  );

  it.each(['connected', 'disconnected', 'community'] as const)(
    'posts a 75-dollar repayment with zero price or tax correction (%s)', async setup => {
      const f = await adjustmentFixture(50000, 7500, 'repayment', false, setup === 'disconnected' ? undefined : 'qbo');
      const refund = await f.providerRefund();
      await f.ack(refund);
      if (setup === 'community') process.env.EDITION = 'community';
      try {
        await f.engine.pollEvents(f.tenant, f.connectionId);
        const invoice = await f.invoice();
        const due = computeBalanceDue({
          totalAmount: Number(invoice.total_amount), creditApplied: Number(invoice.credit_applied), totalPaid: 42500,
        });
        expect(due).toBe(7500);
        const [effect] = await f.effects();
        expect(await f.effects()).toMatchObject([{ effect_kind: 'cash_reversal', effect_id: effect.effect_id }]);
        const operations = await adjustmentAccounting(f.tenant);
        expect(operations).toMatchObject(setup === 'connected' ? [{
          operation: 'algapay_repayment_reversal', payload: {
            cash: { amountMinor: 7500 }, priceReductionMinor: 0, taxReductionMinor: 0, components: [],
            consumedCorrection: null, availableCreditCreatedMinor: 0,
          },
        }] : []);
        if (setup !== 'connected') {
          const connections = await prepareAdjustmentAccounting(f.tenant);
          expect(await db.transaction(trx => queueAdjustmentAccounting(trx, {
            adjustment: f.adjustment, effect, kind: 'algapay_repayment_reversal',
            reversal: { transactionId: refund.transaction_id, allocationId: refund.allocation_id,
              refundId: refund.refund_id, occurredAt: new Date() },
          }, connections))).toEqual({ status: 'not_configured' });
          expect(await adjustmentAccounting(f.tenant)).toHaveLength(0);
        }
        reportS20Evidence(`repayment (${setup})`, {
          due, effectKind: effect.effect_kind, reversalMinor: Number(effect.amount_minor), accountingRows: operations.length,
          priceReductionMinor: operations[0]?.payload.priceReductionMinor, taxReductionMinor: operations[0]?.payload.taxReductionMinor,
        });
      } finally {
        process.env.EDITION = 'ee';
      }
    },
  );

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

  describe('S25 AlgaPay adjustments in Xero (real adapter and client, emulated provider)', () => {
    const REALM = 'connection-a';
    const ORGANISATION = 'organisation-a';
    const APP = 'xero-adjustment-app';
    const FULL_SCOPE = 'offline_access accounting.settings.read accounting.invoices accounting.payments accounting.contacts';
    const ENDPOINTS = ['XERO_API_BASE_URL', 'XERO_OAUTH_TOKEN_URL', 'XERO_CLIENT_ID', 'XERO_CLIENT_SECRET'];
    const previousEnv: Record<string, string | undefined> = {};
    let xero: EmulatorHost;
    let base: string;
    let admin: string;
    let token: string;

    beforeAll(async () => {
      for (const key of ENDPOINTS) previousEnv[key] = process.env[key];
      xero = new EmulatorHost({ emulators: [xeroEmulator], controlPort: 0, ports: { xero: 0 } });
      const started = await xero.start();
      base = `http://127.0.0.1:${started.ports.xero}`;
      admin = `http://127.0.0.1:${started.controlPort}/control/xero`;
      process.env.XERO_API_BASE_URL = `${base}/api.xro/2.0`;
      process.env.XERO_OAUTH_TOKEN_URL = `${base}/connect/token`;
      process.env.XERO_CLIENT_ID = APP;
      process.env.XERO_CLIENT_SECRET = 'secret';
    });

    afterAll(async () => {
      for (const key of ENDPOINTS) {
        if (previousEnv[key] === undefined) delete process.env[key];
        else process.env[key] = previousEnv[key];
      }
      await xero?.stop();
    });

    async function post(path: string, body: unknown) {
      const response = await (await fetch(`${admin}/${path}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      })).json() as { ok: boolean; result: any };
      expect(response.ok, JSON.stringify(response)).toBe(true);
      return response.result;
    }
    const act = (name: string, body: object) => post(`actions/${name}`, { xeroTenantId: ORGANISATION, ...body });
    const read = async (name: string) => (await (await fetch(`${admin}/state/${name}`)).json()).result as any[];
    const notes = () => read('credit-notes');
    const payments = () => read('payments');
    const accountingWrites = async () => (await read('received-requests'))
      .filter(request => ['PUT', 'DELETE'].includes(request.method) && /CreditNotes|Payments/.test(request.path))
      .map(request => `${request.method} ${request.path.split('?')[0].replace('/api.xro/2.0/', '').replace(/(note|alloc)-[a-z0-9]+-[a-f0-9]+/g, '$1')}`);

    async function connect(tenant: string, scope: string, storedScope: string | null = scope) {
      await post('reset', {});
      await post('seed/application', {
        type: 'confidential', clientId: APP, clientSecret: 'secret', redirectUris: ['http://localhost/callback'],
      });
      await post('seed/organisation', { tenantId: ORGANISATION, tenantName: 'Demo' });
      await act('set-connections', { clientId: APP, xeroTenantIds: [ORGANISATION] });
      const authorize = new URL(`${base}/identity/connect/authorize`);
      authorize.search = new URLSearchParams({
        response_type: 'code', client_id: APP, redirect_uri: 'http://localhost/callback', scope,
      }).toString();
      const code = new URL((await fetch(authorize, { redirect: 'manual' })).headers.get('location')!).searchParams.get('code')!;
      const tokens = await (await fetch(`${base}/connect/token`, {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code', code, redirect_uri: 'http://localhost/callback',
          client_id: APP, client_secret: 'secret',
        }),
      })).json() as { access_token: string; refresh_token: string };
      token = tokens.access_token;
      process.env[`TENANT_${tenant}_xero_credentials`] = JSON.stringify({ [REALM]: {
        connectionId: REALM, xeroTenantId: ORGANISATION, accessToken: token, refreshToken: tokens.refresh_token,
        accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        ...(storedScope === null ? {} : { scope: storedScope }),
      } });
    }

    async function api(method: string, path: string, body?: unknown) {
      const response = await fetch(`${base}/api.xro/2.0/${path}`, {
        method, headers: { authorization: `Bearer ${token}`, 'xero-tenant-id': ORGANISATION, 'content-type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      expect(response.status, path).toBe(200);
      return response.json() as Promise<any>;
    }

    const due = async (invoiceId: string) => (await api('GET', `Invoices/${invoiceId}`)).Invoices[0].AmountDue as number;

    async function xeroInvoice(contactId: string, net: number, tax: number, currency = 'USD') {
      return (await api('PUT', 'Invoices', { Invoices: [{
        Type: 'ACCREC', Status: 'AUTHORISED', CurrencyCode: currency, Contact: { ContactID: contactId }, LineAmountTypes: 'Exclusive',
        LineItems: [{ Description: 'Service', Quantity: 1, UnitAmount: net, LineAmount: net,
          ...(tax ? { TaxType: 'OUTPUT', TaxAmount: tax } : { TaxType: 'NONE' }) }],
      }] })).Invoices[0].InvoiceID as string;
    }

    type Options = {
      mode?: 'split' | 'repayment'; scope?: string; storedScope?: string | null; serviceMapped?: boolean;
      cash?: 'refunded' | 'failed';
      /** Bill the $500 as a 10% line, a 7.25% line and an exempt line. */
      mixedRates?: boolean;
      /** Minor units a repayment returns out of the $500 paid. */
      repaid?: number;
      /** Link the original payment as production does; always so for a repayment. */
      linkByPoll?: boolean;
      /** Region tax mapping of the standard line; null leaves it unmapped. */
      taxType?: string | null;
      revenueAccount?: string;
      /** A bank account in another currency that received the original payment. */
      receivedIn?: { accountId: string; code: string; currency: string };
    };

    async function fixture(options: Options = {}) {
      const mode = options.mode ?? 'split';
      const linkByPoll = options.linkByPoll || mode === 'repayment';
      let serviceId = '';
      const prepare = async ({ tenant, itemId }: { tenant: string; itemId: string }) => {
        serviceId = await createTestService({ db, tenantId: tenant } as never, { seedServicePrice: false });
        await db('invoice_charges').where({ tenant, item_id: itemId })
          .update({ service_id: serviceId, tax_region: 'TEST', tax_rate: 11.11, is_taxable: true });
        if (!options.mixedRates) return;
        const line = (description: string, net: number, tax: number, region: string | null, rate: number) => ({
          description, unit_price: net, net_amount: net, tax_amount: tax, total_price: net + tax,
          service_id: serviceId, tax_region: region, tax_rate: rate, is_taxable: tax > 0,
          tax_treatment: tax ? 'taxable' : 'non_taxable',
        });
        const { invoice_id } = await db('invoice_charges').where({ tenant, item_id: itemId }).first('invoice_id');
        await db('invoice_charges').where({ tenant, item_id: itemId })
          .update(line('Standard rated', 20000, 2000, 'TESTA', 10));
        const added = await db('invoice_charges').insert([
          line('Reduced rated', 18000, 1305, 'TESTB', 7.25), line('Exempt', 8695, 0, null, 0),
        ].map(row => ({ ...row, tenant, invoice_id, quantity: 1 }))).returning('item_id');
        await db('invoices').where({ tenant, invoice_id }).update({ subtotal: 46695, tax: 3305 });
        // Neither leg's two-thirds or one-third share of these is a whole cent.
        return [itemId, added[0].item_id, added[1].item_id]
          .map((lineId, index) => ({ lineId, gross: [5000, 5003, 4997][index] }));
      };
      const f = await adjustmentFixture(50000, mode === 'split' ? 10000 : options.repaid ?? 7500, mode, mode === 'split', 'xero', 5000, 50000,
        mode === 'split' ? prepare : undefined, undefined, options.linkByPoll || mode === 'repayment');
      if (options.cash === 'failed') {
        await failCash(f);
        await runAdjustmentCreditWorker(db, f.tenant);
      } else {
        await f.ack(await f.providerRefund());
        await f.engine.pollEvents(f.tenant, f.connectionId);
      }
      if (mode === 'split' && options.cash !== 'failed') {
        const attempt = await f.ledger.attempts().latest(f.adjustment.adjustment_id, f.creditLeg!.leg_id);
        await issueRefundCredit(db, {
          tenant: f.tenant, adjustmentId: f.adjustment.adjustment_id, legId: f.creditLeg!.leg_id,
          attemptId: attempt!.attempt_id,
        });
      }

      await connect(f.tenant, options.scope ?? FULL_SCOPE,
        options.storedScope === undefined ? options.scope ?? FULL_SCOPE : options.storedScope);
      await act('set-tax-rate', { taxType: 'OUTPUT', effectiveRate: options.mixedRates ? 10 : 11.11 });
      await act('set-tax-rate', { taxType: 'OUTPUT2', effectiveRate: 7.25 });
      const contact = await post('seed/contact', { name: 'Client', xeroTenantId: ORGANISATION });
      const originalId = await xeroInvoice(contact.ContactID, 450, 50);
      // Alga cannot push payments to Xero. The bookkeeper records one under the
      // AlgaPay reference, and polling links it.
      if (options.receivedIn) await act('add-bank-account', options.receivedIn);
      const originalPayment = await act('record-payment', {
        invoiceId: originalId, amountCents: 50000,
        ...(linkByPoll ? { reference: f.source.reference_number } : {}),
        ...(options.receivedIn ? { accountId: options.receivedIn.accountId } : {}),
      });

      const ledger = new SyncMappingLedger(db, f.tenant, 'xero');
      const map = (type: string, id: string, remote: string, metadata?: Record<string, unknown>) => ledger.insert({
        algaEntityType: type, algaEntityId: id, externalEntityId: remote, targetRealm: REALM, metadata,
      });
      await map('client', f.clientId, contact.ContactID);
      await map('invoice', f.invoiceId, originalId);
      const scope = { knex: db, tenantId: f.tenant, adapterType: 'xero', targetRealm: REALM };
      const adapter = await XeroAdapter.create();
      const poll = async () => {
        await updateAccountingSyncSettings(db, f.tenant, { autoSyncEnabled: true });
        return runAccountingSyncCycle({ ...scope, adapter, force: true });
      };
      // Linking runs before the export mappings exist, so it writes nothing.
      if (linkByPoll) expect(await poll()).toMatchObject({ status: 'succeeded', stats: { paymentsApplied: 0 } });
      // Carries the revision a pushed payment is saved with, so polling it is a no-op.
      else await map('invoice_payment', f.source.payment_id, originalPayment.PaymentID,
        { sync_token: originalPayment.UpdatedDateUTC });
      if (serviceId && options.serviceMapped !== false) {
        await map('service', serviceId, options.revenueAccount ?? 'CONSULT',
          { xeroTargetKind: options.revenueAccount ? 'account' : 'item' });
      }
      // A Xero tax type maps to one Alga region, so the fixtures never share one.
      if (options.mixedRates) {
        await map('tax_code', 'TESTA', 'OUTPUT');
        await map('tax_code', 'TESTB', 'OUTPUT2');
      } else if (options.taxType !== null) {
        await map('tax_code', 'TEST', options.taxType ?? 'OUTPUT');
      }

      const provider = (await adapter.adjustmentAccounting(f.tenant, REALM))!;
      const operations = await adjustmentAccounting(f.tenant) as AccountingSyncOperation[];
      const run = (current: AdjustmentAccountingProvider = provider, conn = db) =>
        reconcileAdjustmentOperations({ ...scope, knex: conn }, readAdjustmentAccountingConnections, async () => current);
      const settle = async (passes = 4, current?: AdjustmentAccountingProvider) => {
        for (let pass = 0; pass < passes; pass++) await run(current);
      };
      const state = async (name: 'algapay_cash_correction' | 'algapay_spendable_credit' | 'algapay_repayment_reversal') =>
        readAdjustmentReconciliation(db, operations.find(op => op.operation === name)!, readAdjustmentAccountingConnections);
      const cashNote = async () => (await notes()).find(note => Number(note.Total) === 100);
      const creditNote = async () => (await notes()).find(note => Number(note.Total) === 50);
      async function draw(amountMinor = 5000) {
        const invoiceId = await drawReconciliationCredit(f as never, amountMinor);
        const remoteId = await xeroInvoice(contact.ContactID, 500, 0);
        await map('invoice', invoiceId, remoteId);
        return { invoiceId, remoteId };
      }
      return { ...f, scope, adapter, provider, operations, map, run, settle, state, poll, contact, originalId,
        originalPayment, cashNote, creditNote, draw };
    }

    const remaining = async (noteId: string) => (await api('GET', `CreditNotes/${noteId}`)).CreditNotes[0];

    it('delivers the worked split, draw and restoration once each, without importing its own echoes', async () => {
      const f = await fixture();
      const localPayments = await f.payments();
      // The worker stops after the note, before its refund payment is sent.
      const stopped = vi.spyOn(XeroClientService.prototype, 'createPayment')
        .mockRejectedValueOnce(new Error('worker stopped'));
      await f.run();
      stopped.mockRestore();
      expect((await notes()).map(note => Number(note.Total)).sort()).toEqual([100, 50].sort());
      expect(await payments()).toHaveLength(1);
      expect(await f.state('algapay_cash_correction')).not.toMatchObject({ state: 'synced' });
      // The next run records only the payment.
      await f.settle(2);
      expect((await accountingWrites()).sort()).toEqual(['PUT CreditNotes', 'PUT CreditNotes', 'PUT Payments']);
      expect(await f.state('algapay_cash_correction')).toMatchObject({ state: 'synced', evidence: { differences: [] } });
      expect(await f.state('algapay_spendable_credit')).toMatchObject({ state: 'synced', evidence: { differences: [] } });

      const cash = await remaining((await f.cashNote()).CreditNoteID);
      expect(cash).toMatchObject({ Status: 'PAID', Total: 100, RemainingCredit: 0, Allocations: [] });
      expect(cash.Payments).toEqual([expect.objectContaining({ Amount: 100 })]);
      const credit = await remaining((await f.creditNote()).CreditNoteID);
      expect(credit).toMatchObject({ Status: 'AUTHORISED', Total: 50, RemainingCredit: 50, Payments: [], Allocations: [] });
      expect(Number(cash.TotalTax) + Number(credit.TotalTax))
        .toBeCloseTo(f.operations.reduce((sum, op) => sum + Number(op.payload!.taxReductionMinor), 0) / 100, 10);
      expect(await due(f.originalId)).toBe(0);

      // The echoes of all of these are ours, not customer payments.
      expect(await f.poll()).toMatchObject({ status: 'succeeded', stats: { paymentsApplied: 0, paymentsReversed: 0 } });
      await f.run();
      const next = await f.draw();
      await f.settle();
      expect(await due(next.remoteId)).toBe(450);
      expect(await remaining(credit.CreditNoteID)).toMatchObject({ RemainingCredit: 0 });
      expect(await f.state('algapay_spendable_credit')).toMatchObject({ state: 'synced', evidence: { differences: [] } });
      expect(await f.poll()).toMatchObject({ status: 'succeeded', stats: { paymentsApplied: 0, paymentsReversed: 0 } });
      await f.settle(2);
      expect(await f.state('algapay_spendable_credit')).toMatchObject({ state: 'synced' });

      await db.transaction(trx => reverseCreditApplicationsForInvoice(trx, f.tenant, next.invoiceId, f.user.user_id, 'fixture'));
      await f.settle();
      expect(await due(next.remoteId)).toBe(500);
      expect(await remaining(credit.CreditNoteID)).toMatchObject({ RemainingCredit: 50, Allocations: [] });
      expect(await f.state('algapay_spendable_credit')).toMatchObject({ state: 'synced', evidence: { differences: [] } });
      expect(await f.poll()).toMatchObject({ status: 'succeeded', stats: { paymentsApplied: 0, paymentsReversed: 0 } });

      const written = await accountingWrites();
      expect(written).toHaveLength(5);
      await f.settle(3);
      expect(await accountingWrites()).toEqual(written);
      expect(await notes()).toHaveLength(2);
      expect(await payments()).toHaveLength(2);
      expect(await f.payments()).toEqual(localPayments);
      expect((await db('algapay_accounting_steps').where({ tenant: f.tenant })).map(row => row.step).sort())
        .toEqual(['cash_note_refund', 'correction', 'correction', 'credit_application', 'credit_restoration']);
    }, 120_000);

    it('settles a restored draw once its voided invoice is also voided in Xero', async () => {
      const f = await fixture();
      const next = await f.draw();
      await f.settle();
      expect(await due(next.remoteId)).toBe(450);
      await db.transaction(async trx => {
        await reverseCreditApplicationsForInvoice(trx, f.tenant, next.invoiceId, f.user.user_id, 'fixture');
        await trx('invoices').where({ tenant: f.tenant, invoice_id: next.invoiceId }).update({ status: 'cancelled' });
      });
      await f.settle();
      // Alga cannot void in Xero, so the invoice is still collectible there.
      expect(await f.state('algapay_spendable_credit')).toMatchObject({
        state: 'review', reason: 'accounting_economics_mismatch',
        evidence: { differences: [{ field: `openReceivablesMinor.${next.remoteId}`, expected: 0, observed: 50000 }] },
      });
      const written = await accountingWrites();
      expect(written.filter(write => write.startsWith('DELETE'))).toHaveLength(1);

      await act('edit-invoice', { invoiceId: next.remoteId, status: 'VOIDED' });
      expect(await f.poll()).toMatchObject({ status: 'succeeded' });
      await f.settle();
      expect(await db('tenant_external_entity_mappings').where({
        tenant: f.tenant, alga_entity_type: 'invoice', alga_entity_id: next.invoiceId,
      }).first('sync_status')).toMatchObject({ sync_status: 'voided' });
      expect(await f.state('algapay_spendable_credit')).toMatchObject({ state: 'synced', evidence: { differences: [] } });
      expect(await accountingWrites()).toEqual(written);
    }, 120_000);

    it('holds and refuses for a Xero-owned draw while the queued Xero void stays unsupported', async () => {
      const f = await fixture();
      const next = await f.draw();
      await f.settle();
      vi.stubEnv('EDITION', 'ee');
      const hold = () => findAdjustmentVoidHold(f.scope, next.invoiceId);
      await expectAlgaOnlyVoidRefused(f, next.invoiceId);
      // The sync hold concerns returned draws only, and nothing is returned yet.
      expect(await hold()).toBeUndefined();

      await db.transaction(async trx => {
        await reverseCreditApplicationsForInvoice(trx, f.tenant, next.invoiceId, f.user.user_id, 'fixture');
        await trx('invoices').where({ tenant: f.tenant, invoice_id: next.invoiceId }).update({ status: 'cancelled' });
      });
      expect(await hold()).toContain('AlgaPay credit drawn on this invoice');

      await new SyncOperationsRepository(db).enqueue({
        tenant: f.tenant, adapterType: 'xero', targetRealm: REALM, operation: 'void_invoice',
        algaEntityType: 'invoice', algaEntityId: next.invoiceId,
      });
      expect(await f.poll()).toMatchObject({ status: 'succeeded' });
      expect(await db('accounting_sync_operations').where({ tenant: f.tenant, operation: 'void_invoice' }).first())
        .toMatchObject({ status: 'failed', last_error: expect.stringContaining('does not support invoice void') });

      await f.settle();
      expect(await hold()).toBeUndefined();
      expect(await db.transaction(trx => hasAdjustmentCreditInAccounting(trx, f.tenant, next.invoiceId))).toBe(false);
    }, 120_000);

    it('converges when Xero accepts each kind of write and the response is lost', async () => {
      const f = await fixture();
      const lose = (method: 'PUT' | 'DELETE', pathPrefix: string) => act('arm-lost-response', { method, pathPrefix });
      await lose('PUT', '/CreditNotes');
      await lose('PUT', '/CreditNotes');
      await lose('PUT', '/Payments');
      await f.settle();
      const credit = await f.creditNote();
      await lose('PUT', `/CreditNotes/${credit.CreditNoteID}/Allocations`);
      const next = await f.draw();
      await f.settle();
      expect(await due(next.remoteId)).toBe(450);
      await lose('DELETE', `/CreditNotes/${credit.CreditNoteID}/Allocations`);
      await db.transaction(trx => reverseCreditApplicationsForInvoice(trx, f.tenant, next.invoiceId, f.user.user_id, 'fixture'));
      await f.settle();
      expect(await due(next.remoteId)).toBe(500);
      expect(await notes()).toHaveLength(2);
      expect(await payments()).toHaveLength(2);
      expect(await accountingWrites()).toHaveLength(5);
      expect((await db('algapay_accounting_evidence').where({ tenant: f.tenant, kind: 'write_returned' }))
        .filter(row => row.evidence.outcome === 'unknown')).toHaveLength(5);
      expect(await f.state('algapay_cash_correction')).toMatchObject({ state: 'synced' });
      expect(await f.state('algapay_spendable_credit')).toMatchObject({ state: 'synced' });
    }, 120_000);

    it('creates one effect per step when a stale worker writes alongside the current one', async () => {
      const f = await fixture();
      const attempts: string[] = [];
      // Both requests reach Xero with nothing recorded locally, as after a lost lease.
      const doubled: AdjustmentAccountingProvider = Object.assign(Object.create(f.provider), {
        write: async (...args: Parameters<AdjustmentAccountingProvider['write']>) => {
          const results = await Promise.allSettled([f.provider.write(...args), f.provider.write(...args)]);
          attempts.push(`${args[0].step}:${results.filter(result => result.status === 'fulfilled').length}`);
        },
      });
      await Promise.all([f.run(doubled), f.run(doubled)]);
      await f.settle(3, doubled);
      // Two equal draws from one note onto one invoice.
      const next = await f.draw(2500);
      await runWithTenant(f.tenant, () =>
        applyCreditToInvoiceInternal(f.tenant, f.user, f.clientId, next.invoiceId, 2500));
      await f.settle(5, doubled);
      expect(await notes()).toHaveLength(2);
      expect(await payments()).toHaveLength(2);
      const credit = await remaining((await f.creditNote()).CreditNoteID);
      expect(credit.Allocations.map((item: any) => item.Amount)).toEqual([25, 25]);
      expect(await due(next.remoteId)).toBe(450);
      expect(attempts.map(item => item.split(':')[0]).sort()).toEqual(
        ['cash_note_refund', 'correction', 'correction', 'credit_application', 'credit_application']);
      const bound = await db('tenant_external_entity_mappings')
        .where({ tenant: f.tenant, alga_entity_type: 'algapay_credit_application' });
      expect(new Set(bound.map(row => row.external_entity_id)).size).toBe(2);
      expect(await f.state('algapay_spendable_credit')).toMatchObject({ state: 'synced' });
    }, 120_000);

    it.each([
      ['a grant without payment writes', 'offline_access accounting.settings.read accounting.invoices accounting.payments.read accounting.contacts', undefined, 'xero_payment_permission_missing', 1],
      ['an unknown grant', FULL_SCOPE, null, 'xero_credit_note_permission_missing', 0],
    ])('blocks with %s and leaves no cash note behind', async (_name, scope, storedScope, reason, spendableNotes) => {
      const f = await fixture({ scope, storedScope });
      await f.settle();
      expect(await f.state('algapay_cash_correction')).toMatchObject({ state: 'blocked', reason });
      expect(await f.cashNote()).toBeUndefined();
      expect(await notes()).toHaveLength(spendableNotes);
      expect(await payments()).toHaveLength(1);
    }, 60_000);

    it('blocks an unmapped service and an unusable refund account before writing', async () => {
      const unmapped = await fixture({ serviceMapped: false });
      await unmapped.settle(2);
      expect(await unmapped.state('algapay_cash_correction')).toMatchObject({ state: 'blocked', reason: 'xero_service_mapping_missing' });
      expect(await unmapped.state('algapay_spendable_credit')).toMatchObject({ state: 'blocked', reason: 'xero_service_mapping_missing' });
      expect(await accountingWrites()).toEqual([]);

      const account = await fixture();
      await act('delete-payment', { paymentId: account.originalPayment.PaymentID });
      await account.settle(2);
      expect(await account.state('algapay_cash_correction')).toMatchObject({ state: 'blocked', reason: 'xero_refund_account_unavailable' });
      expect(await account.cashNote()).toBeUndefined();
    }, 90_000);

    it('sends an unsolicited allocation, a removed refund and a voided note to review without rewriting', async () => {
      const f = await fixture();
      await f.settle(3);
      const credit = await f.creditNote();
      const outside = await xeroInvoice(f.contact.ContactID, 500, 0);
      await f.map('invoice', randomUUID(), outside);
      await act('allocate-credit', { creditNoteId: credit.CreditNoteID, invoiceId: outside, amountCents: 1000 });
      expect(await f.poll()).toMatchObject({ stats: { paymentsApplied: 0, paymentsReversed: 0 } });
      await f.run();
      expect(await f.state('algapay_spendable_credit')).toMatchObject({ state: 'review' });
      await f.draw();
      await f.settle(3);
      expect((await remaining(credit.CreditNoteID)).Allocations).toHaveLength(1);

      const refund = (await payments()).find(payment => payment.Amount === 100)!;
      await act('delete-payment', { paymentId: refund.PaymentID });
      await f.poll();
      await f.settle(2);
      expect(await f.state('algapay_cash_correction')).toMatchObject({ state: 'review' });
      expect(await payments()).toHaveLength(2);
      await act('void-credit-note', { creditNoteId: (await f.cashNote()).CreditNoteID });
      await f.settle(2);
      expect(await f.state('algapay_cash_correction')).toMatchObject({ state: 'review' });
      expect(await notes()).toHaveLength(2);
    }, 120_000);

    const syncStates = async (tenant: string) => Promise.all(
      (await adjustmentAccounting(tenant) as AccountingSyncOperation[]).map(async op => [
        op.operation, (await readAdjustmentReconciliation(db, op, readAdjustmentAccountingConnections))?.state,
      ]));

    it('exports only the outstanding cash effect once a failed cash leg is repaired', async () => {
      const f = await fixture({ cash: 'failed' });
      await f.settle(3);
      expect(await syncStates(f.tenant)).toEqual([['algapay_spendable_credit', 'synced']]);
      expect(await accountingWrites()).toEqual(['PUT CreditNotes']);
      const [credit] = await notes();

      expect(await retry(f)).toMatchObject({ kind: 'retry_accepted' });
      expect((await f.engine.dispatchOutbox(f.tenant, f.connectionId)).succeeded).toBe(1);
      await f.engine.pollEvents(f.tenant, f.connectionId);
      await f.settle(3);
      expect(await accountingWrites()).toEqual(['PUT CreditNotes', 'PUT CreditNotes', 'PUT Payments']);
      expect((await syncStates(f.tenant)).sort()).toEqual(
        [['algapay_cash_correction', 'synced'], ['algapay_spendable_credit', 'synced']]);
      expect(await remaining(credit.CreditNoteID)).toEqual(expect.objectContaining({ Total: 50, RemainingCredit: 50 }));
      expect(await remaining((await f.cashNote()).CreditNoteID)).toMatchObject({ RemainingCredit: 0 });
      expect(await due(f.originalId)).toBe(0);
    }, 120_000);

    it('exports a converted failed cash leg as more credit, with no cash correction', async () => {
      const f = await fixture({ cash: 'failed' });
      await f.settle(3);
      expect(await convert(f)).toMatchObject({ kind: 'conversion_accepted' });
      await runAdjustmentCreditWorker(db, f.tenant);
      await f.settle(4);
      expect(await syncStates(f.tenant)).toEqual(
        [['algapay_spendable_credit', 'synced'], ['algapay_spendable_credit', 'synced']]);
      expect(await accountingWrites()).toEqual(['PUT CreditNotes', 'PUT CreditNotes']);
      const credits = await Promise.all((await notes()).map(note => remaining(note.CreditNoteID)));
      expect(credits.map(note => note.RemainingCredit).sort((a, b) => a - b)).toEqual([50, 100]);
      expect(await payments()).toHaveLength(1);
    }, 120_000);

    it('ignores a restored allocation that Xero keeps listed as deleted', async () => {
      const f = await fixture();
      await f.settle(3);
      await act('keep-deleted-allocations', {});
      const next = await f.draw();
      await f.settle();
      expect(await due(next.remoteId)).toBe(450);
      expect(await f.poll()).toMatchObject({ status: 'succeeded' });
      await db.transaction(trx => reverseCreditApplicationsForInvoice(trx, f.tenant, next.invoiceId, f.user.user_id, 'fixture'));
      await f.settle();
      const credit = await remaining((await f.creditNote()).CreditNoteID);
      expect(credit).toMatchObject({ RemainingCredit: 50, Allocations: [expect.objectContaining({ IsDeleted: true })] });
      expect(await due(next.remoteId)).toBe(500);
      const written = await accountingWrites();
      const localPayments = await f.payments();

      expect(await f.poll()).toMatchObject({ status: 'succeeded', stats: { paymentsApplied: 0, paymentsReversed: 0 } });
      // Re-verification would close a review raised here, so look for one ever filed.
      expect(await db('workflow_tasks').where({ tenant: f.tenant })).toEqual([]);
      await f.settle(2);
      expect(await f.state('algapay_spendable_credit')).toMatchObject({ state: 'synced', evidence: { differences: [] } });
      expect(await accountingWrites()).toEqual(written);
      expect(await f.payments()).toEqual(localPayments);
    }, 120_000);

    const minorUnits = (value: number) => Math.round(value * 100);

    it('stores exact per-line net and tax for mixed rates and an exempt line split across both notes', async () => {
      const f = await fixture({ mixedRates: true });
      await f.settle(3);
      const tables = algapayAdjustmentTables(db, f.tenant);
      const match = { adjustment_id: f.adjustment.adjustment_id };
      const components = await tables.components().findMany(match);
      const allocations = await tables.componentAllocations().findMany(match);
      const charges = await db('invoice_charges').where({ tenant: f.tenant })
        .whereIn('item_id', components.map(row => row.source_item_id));
      const description = (componentId: string) => charges.find(charge =>
        charge.item_id === components.find(row => row.component_id === componentId)!.source_item_id)!.description;
      expect(components).toHaveLength(3);

      for (const [legId, note] of [[f.leg.leg_id, await f.cashNote()], [f.creditLeg!.leg_id, await f.creditNote()]] as const) {
        const own = allocations.filter(row => row.leg_id === legId);
        expect(note.LineItems.map((line: any) =>
          [line.Description, minorUnits(line.LineAmount), minorUnits(line.TaxAmount), line.TaxType]).sort())
          .toEqual(own.map(row => {
            const name = description(row.component_id);
            return [name, Number(row.discounted_base_minor), Number(row.tax_minor),
              ({ 'Standard rated': 'OUTPUT', 'Reduced rated': 'OUTPUT2', Exempt: 'NONE' } as Record<string, string>)[name]];
          }).sort());
        expect(minorUnits(note.Total)).toBe(own.reduce((sum, row) => sum + Number(row.gross_minor), 0));
        expect(minorUnits(note.TotalTax)).toBe(own.reduce((sum, row) => sum + Number(row.tax_minor), 0));
      }
      // The legs add back to each selected line, so no cent is lost or invented.
      expect(components.map(component => [description(component.component_id), allocations
        .filter(row => row.component_id === component.component_id)
        .reduce((sum, row) => sum + Number(row.gross_minor), 0)]).sort())
        .toEqual([['Exempt', 4997], ['Reduced rated', 5003], ['Standard rated', 5000]]);
      expect(await f.state('algapay_cash_correction')).toMatchObject({ state: 'synced', evidence: { differences: [] } });
      expect(await f.state('algapay_spendable_credit')).toMatchObject({ state: 'synced', evidence: { differences: [] } });
    }, 120_000);

    /** The two correction requests the engine builds, captured before anything is written. */
    async function correctionRequests(f: Awaited<ReturnType<typeof fixture>>) {
      const requests: AdjustmentAccountingStepRequest[] = [];
      await f.run(Object.assign(Object.create(f.provider), {
        writeRefusal: async (request: AdjustmentAccountingStepRequest) => {
          requests.push(request);
          return 'held_by_test';
        },
      }));
      expect(requests.map(request => request.step)).toEqual(['correction', 'correction']);
      return {
        cash: requests.find(request => request.source.consumedCorrection)!,
        spendable: requests.find(request => !request.source.consumedCorrection)!,
      };
    }

    function restated(
      request: AdjustmentAccountingStepRequest, currency: string, gross: number, tax: number,
      taxComponents?: { taxId: string; amount: number }[],
    ): AdjustmentAccountingStepRequest {
      const [component] = request.source.components as Record<string, any>[];
      return { ...request, source: {
        ...request.source, currency, confirmedAmountMinor: gross,
        components: [{
          ...component, grossMinor: gross, discountedBaseMinor: gross - tax, taxMinor: tax,
          taxComponents: taxComponents ?? [{ ...component.taxComponents[0], amount: tax }],
        }],
      } };
    }

    // The AlgaPay fixture settles in USD only, so the provider is driven directly.
    it('writes zero-decimal amounts unscaled for the note, refund payment and allocation', async () => {
      const f = await fixture();
      const requests = await correctionRequests(f);
      await act('add-bank-account', { accountId: 'acct-jpy', code: '091', currency: 'JPY' });
      const original = await xeroInvoice(f.contact.ContactID, 45000, 5000, 'JPY');
      const paid = await act('record-payment', { invoiceId: original, amountCents: 5_000_000, accountId: 'acct-jpy' });
      const prerequisiteIds = { customer: f.contact.ContactID, invoice: original, payment: paid.PaymentID as string };
      const found = async (request: AdjustmentAccountingStepRequest) => {
        const result = await f.provider.lookup(request);
        if (result.kind !== 'found') throw new Error(`${request.step}: ${result.kind}`);
        return result.record;
      };

      const cash = { ...restated(requests.cash, 'JPY', 10001, 909), prerequisiteIds };
      expect(await f.provider.writeRefusal!(cash)).toBeUndefined();
      await f.provider.write(cash);
      const cashRecord = await found(cash);
      const refund: AdjustmentAccountingStepRequest = {
        ...cash, step: 'cash_note_refund', reference: `cash-note-refund:${cash.effectId}`,
        prerequisiteIds: { ...prerequisiteIds, cashNote: cashRecord.remoteId },
      };
      await f.provider.write(refund);
      const cashNote = await remaining(cashRecord.remoteId);
      expect(cashNote).toMatchObject({ CurrencyCode: 'JPY', Total: 10001, TotalTax: 909, RemainingCredit: 0 });
      expect(cashNote.LineItems).toEqual([expect.objectContaining({ LineAmount: 9092, TaxAmount: 909 })]);
      expect(cashNote.Payments).toEqual([expect.objectContaining({ Amount: 10001 })]);
      expect(await f.provider.observe({
        binding: cash.binding, source: cash.source, steps: [cash, refund],
        records: [cashRecord, await found(refund)], sourceIds: prerequisiteIds, invoiceIds: [original],
      })).toMatchObject({ economics: {
        currency: 'JPY', sourceInvoiceMinor: 50000, sourcePaymentMinor: 50000, effectMinor: 10001,
        taxReductionMinor: 909, revenueReductionMinor: 9092, remainingCreditMinor: 0, cashMovementMinor: -10001,
        openReceivablesMinor: { [original]: 0 },
      } });

      const spendable = { ...restated(requests.spendable, 'JPY', 5003, 455), prerequisiteIds };
      await f.provider.write(spendable);
      const noteId = (await found(spendable)).remoteId;
      const next = await xeroInvoice(f.contact.ContactID, 5000, 0, 'JPY');
      const application: AdjustmentAccountingStepRequest = {
        ...spendable, step: 'credit_application', amountMinor: 1234,
        prerequisiteIds: { ...prerequisiteIds, creditNote: noteId, invoice: next },
      };
      const evidence = await f.provider.inspectCreditApplication!(application);
      expect(evidence).toMatchObject({
        currency: 'JPY', amountMinor: 1234, availableCreditMinor: 5003, invoiceOpenMinor: 5000, compatible: true,
      });
      await f.provider.write(application, evidence);
      const drawn = await remaining(noteId);
      expect(drawn).toMatchObject({ Total: 5003, TotalTax: 455, RemainingCredit: 3769 });
      expect(drawn.Allocations).toEqual([expect.objectContaining({ Amount: 1234 })]);
      expect(await due(next)).toBe(3766);
      await f.provider.write({
        ...application, step: 'credit_restoration', prerequisiteIds: {
          ...application.prerequisiteIds, application: `creditnote:${noteId}:alloc:${drawn.Allocations[0].AllocationID}`,
        },
      });
      expect(await remaining(noteId)).toMatchObject({ RemainingCredit: 5003, Allocations: [] });
      expect(await due(next)).toBe(5000);
    }, 120_000);

    it('blocks a currency finer than two decimals and a line with two tax types, writing nothing', async () => {
      const f = await fixture();
      const requests = await correctionRequests(f);
      await f.map('tax_code', 'TESTB', 'OUTPUT2');
      const twoTaxes = [{ taxId: 'internal:TEST:11.11', amount: 500 }, { taxId: 'internal:TESTB:7.25', amount: 500 }];
      for (const request of [requests.cash, requests.spendable]) {
        const gross = request.source.confirmedAmountMinor as number;
        for (const [changed, reason] of [
          [restated(request, 'KWD', gross, 1000), 'xero_currency_precision_unsupported'],
          [restated(request, 'USD', gross, 1000, twoTaxes), 'xero_mixed_tax_line_unsupported'],
        ] as const) {
          expect(await f.provider.writeRefusal!(changed)).toBe(reason);
          await expect(f.provider.write(changed)).rejects.toThrow(reason);
        }
      }
      expect(await accountingWrites()).toEqual([]);
    }, 90_000);

    const REPAYMENT = 'algapay_repayment_reversal';
    const untouched = { paymentsApplied: 0, paymentsReversed: 0 };

    type Fixture = Awaited<ReturnType<typeof fixture>>;

    /** What staff do to close one repayment exception, in Xero and in Alga. */
    async function staffFor(f: Fixture, operation: AccountingSyncOperation) {
      if (!await db('user_roles').where({ tenant: f.tenant, role_id: f.roleId }).first()) await f.grantRecovery();
      if (!await db('permissions').where({ tenant: f.tenant, resource: 'accounting_integrations' }).first()) {
        const [permission] = await db('permissions').insert({
          tenant: f.tenant, resource: 'accounting_integrations', action: 'remote_mutate', msp: true,
        }).returning('permission_id');
        await db('role_permissions').insert({ tenant: f.tenant, role_id: f.roleId, permission_id: permission.permission_id });
      }
      const row = () => db('algapay_accounting_reconciliations').where({ tenant: f.tenant, op_id: operation.op_id }).first();
      const state = () => readAdjustmentReconciliation(db, operation, readAdjustmentAccountingConnections);
      /** The server action staff call, against the real adapter, client and provider. */
      const close = async (reference: string) => (await runWithApiKeyUser(f.user, async () =>
        manuallyReconcileAlgaPayAccountingAction({
          operationId: operation.op_id, revision: (await row()).revision, reference,
          reason: 'Corrected the payment in Xero with finance',
        }))).status;
      const tag = `algapay:${operation.alga_entity_id}`;
      const removeOriginal = () => act('delete-payment', { paymentId: f.originalPayment.PaymentID });
      const record = async (amountCents: number, extra: Record<string, unknown> = { reference: tag }) =>
        (await act('record-payment', { invoiceId: f.originalId, amountCents, ...extra })).PaymentID as string;
      return { operation, row, state, close, tag, removeOriginal, record,
        removed: `${f.originalPayment.PaymentID}:removed` };
    }

    async function repaymentFixture(repaid = 7500) {
      const f = await fixture({ mode: 'repayment', repaid });
      const staff = await staffFor(f, f.operations[0]);
      const invoice = async () => (await api('GET', `Invoices/${f.originalId}`)).Invoices[0];
      const local = async () => ({
        payments: await f.payments(),
        invoice: await db('invoices').where({ tenant: f.tenant, invoice_id: f.invoiceId })
          .first('status', 'total_amount', 'tax', 'credit_applied'),
      });
      /** The poller's own attempt to reverse the removed payment locally, which is refused. */
      const refusedReversals = async () => (await db('workflow_tasks').where({ tenant: f.tenant })
        .whereRaw("context_data->>'reason' = ?", ['linked_adjustment_payment'])).length;
      return { ...f, ...staff, invoice, local, refusedReversals };
    }

    /** A further adjustment of the same payment: quoted, submitted, paid out and posted. */
    async function adjustAgain(f: Fixture, mode: 'refund' | 'repayment', amount: number) {
      if (!await db('user_roles').where({ tenant: f.tenant, role_id: f.roleId }).first()) await f.grantRecovery();
      const known = (await adjustmentAccounting(f.tenant) as AccountingSyncOperation[]).map(op => op.op_id);
      await f.submitAdjustment({ mode, amount });
      // A repayment first withdraws the payment request, so its refund can take a second dispatch.
      let added: AccountingSyncOperation[] = [];
      for (let round = 0; round < 4 && !added.length; round++) {
        await db('algapay_command_outbox').where({ tenant: f.tenant, status: 'pending' })
          .update({ next_attempt_at: host.clock.now() });
        await f.engine.dispatchOutbox(f.tenant, f.connectionId);
        await f.engine.pollEvents(f.tenant, f.connectionId);
        added = (await adjustmentAccounting(f.tenant) as AccountingSyncOperation[]).filter(op => !known.includes(op.op_id));
      }
      expect(added, JSON.stringify(await db('algapay_command_outbox').where({ tenant: f.tenant })
        .select('operation', 'status', 'last_error_code'))).toHaveLength(1);
      return added[0];
    }

    it('leaves a repayment blocked as unsupported with nothing written', async () => {
      const f = await repaymentFixture();
      const blocked = { state: 'blocked', reason: 'xero_repayment_reversal_unsupported' };
      await f.settle(2);
      expect(await f.state(REPAYMENT)).toMatchObject(blocked);
      expect(await f.poll()).toMatchObject({ status: 'succeeded', stats: untouched });
      await f.settle(3);
      expect(await f.state(REPAYMENT)).toMatchObject(blocked);
      expect(await accountingWrites()).toEqual([]);
      expect(await notes()).toEqual([]);
      expect(await payments()).toHaveLength(1);
    }, 60_000);

    it('closes a part repayment on the re-recorded payment, without a second local reversal, and reopens on drift', async () => {
      const f = await repaymentFixture();
      await f.settle(2);
      const before = await f.local();
      const sale = await f.invoice();
      expect(sale).toMatchObject({ Total: 500, TotalTax: 50, AmountDue: 0 });

      await f.removeOriginal();
      const replacement = await f.record(42500);
      // The poll sees the removal and the new payment. Neither touches local money.
      expect(await f.poll()).toMatchObject({ status: 'succeeded', stats: untouched });
      expect(await f.local()).toEqual(before);
      expect(await f.refusedReversals()).toBe(1);
      await f.settle(2);
      expect(['blocked', 'review']).toContain((await f.state(REPAYMENT))?.state);
      expect((await f.row()).pending_inbound).toEqual([expect.objectContaining({ id: replacement })]);

      expect(await f.close(replacement)).toBe('manually_reconciled');
      expect(await f.state(REPAYMENT)).toMatchObject({ state: 'manually_reconciled',
        manual_resolution: { operator: f.user.user_id, reference: replacement, verification: {
          differences: [], observed: { economics: {
            currency: 'USD', sourceInvoiceMinor: 50000, sourcePaymentMinor: 50000, effectMinor: 7500,
            cashMovementMinor: -7500, taxReductionMinor: 0, revenueReductionMinor: 0, remainingCreditMinor: 0,
            openReceivablesMinor: { [f.originalId]: 7500 },
          } },
        } } });
      expect((await f.row()).pending_inbound).toEqual([]);
      expect(await f.invoice()).toMatchObject({ Total: sale.Total, TotalTax: sale.TotalTax, AmountDue: 75 });

      expect(await f.poll()).toMatchObject({ status: 'succeeded', stats: untouched });
      await f.settle(3);
      expect(await f.state(REPAYMENT)).toMatchObject({ state: 'manually_reconciled' });
      expect(await f.local()).toEqual(before);

      // A payment that appears in Xero only: the receivable no longer matches.
      const extra = await f.record(500, {});
      await f.run();
      expect(await f.state(REPAYMENT)).toMatchObject({ state: 'review', reason: 'manual_reconciliation_diverged',
        evidence: { differences: [{ field: `openReceivablesMinor.${f.originalId}`, expected: 7500, observed: 7000 }] } });
      expect(await f.close(replacement)).toBe('rejected');
      await act('delete-payment', { paymentId: extra });
      await f.run();
      expect(await f.state(REPAYMENT)).toMatchObject({ state: 'manually_reconciled' });

      await act('delete-payment', { paymentId: replacement });
      expect(await f.poll()).toMatchObject({ status: 'succeeded', stats: untouched });
      await f.run();
      expect(await f.state(REPAYMENT)).toMatchObject({ state: 'review' });
      expect(await f.close(replacement)).toBe('rejected');
      expect(await f.local()).toEqual(before);
      expect(await accountingWrites()).toEqual([]);
    }, 120_000);

    it('closes a full repayment on the removed payment and stays closed when the removal is polled', async () => {
      const f = await repaymentFixture(50000);
      await f.settle(2);
      const before = await f.local();
      expect(await f.close(f.removed)).toBe('rejected');
      await f.removeOriginal();
      // A bare ID names no decision about the payment.
      expect(await f.close(f.originalPayment.PaymentID)).toBe('rejected');
      expect(await f.close(f.removed)).toBe('manually_reconciled');
      expect(await f.state(REPAYMENT)).toMatchObject({ state: 'manually_reconciled', manual_resolution: {
        verification: { differences: [], observed: { economics: {
          effectMinor: 50000, cashMovementMinor: -50000, openReceivablesMinor: { [f.originalId]: 50000 },
        } } },
      } });
      expect(await f.invoice()).toMatchObject({ Total: 500, TotalTax: 50, AmountDue: 500 });

      expect(await f.refusedReversals()).toBe(0);
      expect(await f.poll()).toMatchObject({ status: 'succeeded', stats: untouched });
      expect(await f.refusedReversals()).toBe(1);
      await f.settle(3);
      expect(await f.state(REPAYMENT)).toMatchObject({ state: 'manually_reconciled' });
      expect(await f.local()).toEqual(before);

      // The client pays the restored receivable: once both ledgers hold it, the same evidence closes it again.
      await f.record(50000, {});
      await f.run();
      expect(await f.state(REPAYMENT)).toMatchObject({ state: 'review', reason: 'manual_reconciliation_diverged' });
      expect(await f.poll()).toMatchObject({ status: 'succeeded', stats: { paymentsApplied: 1, paymentsReversed: 0 } });
      await f.run();
      expect(await f.state(REPAYMENT)).toMatchObject({ state: 'review' });
      expect(await f.close(f.removed)).toBe('manually_reconciled');
      expect(await accountingWrites()).toEqual([]);
    }, 120_000);

    it('rejects repayment evidence that does not show the restored receivable', async () => {
      const f = await repaymentFixture();
      await f.settle(2);
      const rejected = async (label: string, reference: string) =>
        expect(await f.close(reference), label).toBe('rejected');

      await rejected('invoice still paid, original payment named', f.originalPayment.PaymentID);
      await rejected('invoice still paid, removal claimed', f.removed);
      await f.removeOriginal();
      await rejected('retained money not recorded again', f.removed);
      await rejected('missing reference', ' ');
      await rejected('unknown reference', 'no-such-payment');

      // Each wrong record is removed before the next, so only one fault is live.
      const wrong = async (label: string, amountCents: number, extra?: Record<string, unknown>) => {
        const id = await f.record(amountCents, extra);
        await rejected(label, id);
        await act('delete-payment', { paymentId: id });
      };
      await wrong('no reference', 42500, {});
      await wrong('another effect', 42500, { reference: `algapay:${randomUUID()}` });
      await wrong('too little retained', 40000);
      await wrong('too much retained', 45000);
      await act('add-bank-account', { accountId: 'acct-other', code: '092', currency: 'USD' });
      await wrong('another account', 42500, { reference: f.tag, accountId: 'acct-other' });
      const elsewhere = await xeroInvoice(f.contact.ContactID, 450, 50);
      const misplaced = await act('record-payment', { invoiceId: elsewhere, amountCents: 42500, reference: f.tag });
      await rejected('another invoice', misplaced.PaymentID);
      await act('delete-payment', { paymentId: misplaced.PaymentID });

      const replacement = await f.record(42500);
      // Facts the emulator cannot edit on a paid invoice are changed as they are read.
      const readInvoice = XeroClientService.prototype.getInvoiceRecord;
      for (const [label, change] of [
        ['another contact', { Contact: { ContactID: 'someone-else' } }],
        ['another currency', { CurrencyCode: 'EUR' }],
        ['changed sale', { Total: 425 }],
        ['changed tax', { TotalTax: 42.5 }],
        ['voided invoice', { Status: 'VOIDED' }],
        ['unreadable amount due', { AmountDue: undefined }],
      ] as const) {
        const spy = vi.spyOn(XeroClientService.prototype, 'getInvoiceRecord').mockImplementation(async function (id) {
          const found = await readInvoice.call(this, id);
          return found && { ...found, ...change };
        });
        await rejected(label, replacement);
        spy.mockRestore();
      }
      for (const method of ['getInvoiceRecord', 'getPayment'] as const) {
        const spy = vi.spyOn(XeroClientService.prototype, method).mockRejectedValue(new Error('unreadable'));
        await rejected(`unreadable ${method}`, replacement);
        spy.mockRestore();
      }

      expect((await f.state(REPAYMENT))?.state).not.toMatch(/synced|manually_reconciled/);
      expect(await db('algapay_accounting_evidence').where({ tenant: f.tenant, kind: 'manual_resolution' })).toEqual([]);
      expect(await accountingWrites()).toEqual([]);
      // Nothing above spoiled the exception: the right record still closes it.
      expect(await f.close(replacement)).toBe('manually_reconciled');
    }, 120_000);

    const siblingStates = async (f: Fixture) => Object.fromEntries(await Promise.all(
      f.operations.map(async op => [op.operation,
        await readAdjustmentReconciliation(db, op, readAdjustmentAccountingConnections)] as const)));
    const settled = { state: 'synced', evidence: { differences: [] } };

    it.each([
      ['exported before the repayment', true],
      ['still to be exported', false],
    ])('keeps a split %s working once the repayment of the same payment is closed', async (_name, exported) => {
      const f = await fixture({ linkByPoll: true });
      if (exported) {
        await f.settle();
        expect(await siblingStates(f)).toMatchObject(
          { algapay_cash_correction: settled, algapay_spendable_credit: settled });
      }
      const staff = await staffFor(f, await adjustAgain(f, 'repayment', 7500));
      await staff.removeOriginal();
      const replacement = await staff.record(42500);
      expect(await f.poll()).toMatchObject({ status: 'succeeded', stats: untouched });
      await f.settle();
      // Nothing has verified the removal yet, so the sibling adjustments are held.
      const held = await siblingStates(f);
      expect(held.algapay_spendable_credit).toMatchObject({ state: 'review' });
      expect(held.algapay_cash_correction).toMatchObject(exported
        ? { state: 'review' } : { state: 'blocked', reason: 'xero_refund_account_unavailable' });
      const written = await accountingWrites();

      expect(await staff.close(replacement)).toBe('manually_reconciled');
      await f.settle();
      expect(await siblingStates(f)).toMatchObject(
        { algapay_cash_correction: settled, algapay_spendable_credit: settled });
      expect(await staff.state()).toMatchObject({ state: 'manually_reconciled' });
      expect(await due(f.originalId)).toBe(75);
      // An exported split gets nothing more; a held one writes only its outstanding refund.
      if (exported) expect(await accountingWrites()).toEqual(written);
      expect((await accountingWrites()).sort()).toEqual(['PUT CreditNotes', 'PUT CreditNotes', 'PUT Payments']);
      expect(await f.poll()).toMatchObject({ status: 'succeeded', stats: untouched });
    }, 120_000);

    it('exports a refund made after a closed repayment from the removed payment\'s account', async () => {
      const f = await repaymentFixture();
      await f.settle(1);
      await f.removeOriginal();
      const replacement = await f.record(42500);
      expect(await f.close(replacement)).toBe('manually_reconciled');

      // Give the original charge the service and tax identity a refund exports.
      const serviceId = await createTestService({ db, tenantId: f.tenant } as never, { seedServicePrice: false });
      await db('invoice_charges').where({ tenant: f.tenant, invoice_id: f.invoiceId })
        .update({ service_id: serviceId, tax_region: 'TEST', tax_rate: 11.11, is_taxable: true });
      await f.map('service', serviceId, 'CONSULT', { xeroTargetKind: 'item' });
      const refund = await adjustAgain(f, 'refund', 10000);
      await f.settle();
      expect(await readAdjustmentReconciliation(db, refund, readAdjustmentAccountingConnections)).toMatchObject(settled);
      expect(await accountingWrites()).toEqual(['PUT CreditNotes', 'PUT Payments']);
      expect((await payments()).find(payment => payment.Amount === 100)?.Account.AccountID).toBe('acct-bank');
      expect(await due(f.originalId)).toBe(75);
      expect(await f.state()).toMatchObject({ state: 'manually_reconciled' });
    }, 120_000);

    it('still holds sibling adjustments when the payment is removed with no repayment to explain it', async () => {
      const f = await fixture({ linkByPoll: true });
      await f.settle();
      const written = await accountingWrites();
      await act('delete-payment', { paymentId: f.originalPayment.PaymentID });
      await act('record-payment', {
        invoiceId: f.originalId, amountCents: 42500, reference: `algapay:${f.operations[0].alga_entity_id}`,
      });
      await f.settle();
      const held = { state: 'review', reason: 'provider_evidence_unavailable_or_conflicting' };
      expect(await siblingStates(f)).toMatchObject(
        { algapay_cash_correction: held, algapay_spendable_credit: held });
      expect(await accountingWrites()).toEqual(written);
    }, 120_000);

    it('closes only the later of two part repayments of one payment', async () => {
      const f = await repaymentFixture();
      await f.settle(1);
      await f.removeOriginal();
      const first = await f.record(42500);
      expect(await f.close(first)).toBe('manually_reconciled');

      const second = await staffFor(f, await adjustAgain(f, 'repayment', 2500));
      await f.settle(2);
      expect(await f.state()).toMatchObject({ state: 'review' });
      await act('delete-payment', { paymentId: first });
      const replacement = await second.record(40000);
      expect(await f.poll()).toMatchObject({ status: 'succeeded', stats: untouched });
      await f.settle(2);

      expect(await second.close(replacement)).toBe('manually_reconciled');
      expect(await second.state()).toMatchObject({ manual_resolution: { verification: {
        differences: [], observed: { economics: {
          effectMinor: 2500, openReceivablesMinor: { [f.originalId]: 10000 },
        } },
      } } });
      expect(await due(f.originalId)).toBe(100);
      await f.settle(3);
      expect(await second.state()).toMatchObject({ state: 'manually_reconciled' });
      expect(await f.state()).toMatchObject({ state: 'review' });
      expect(await f.close(first)).toBe('rejected');
      expect(await f.close(replacement)).toBe('rejected');
      expect(await accountingWrites()).toEqual([]);
    }, 120_000);

    it.each([
      ['an unmapped tax region', { taxType: null }, undefined, 'xero_tax_mapping_missing', true],
      ['a tax type Xero does not have', { taxType: 'NOPE' }, undefined, 'xero_tax_mapping_missing', true],
      ['a mapped tax type at another rate', {}, 15, 'xero_tax_rate_mismatch', true],
      ['an archived revenue account', { revenueAccount: '299' }, undefined, 'xero_revenue_account_unavailable', true],
      // Only the cash correction refunds from an account; the spendable note is still right.
      ['a refund account in another currency', { receivedIn: { accountId: 'acct-eur', code: '093', currency: 'EUR' } },
        undefined, 'xero_refund_account_currency_mismatch', false],
    ] as const)('blocks export for %s before writing', async (_name, options, rate, reason, bothBlocked) => {
      const f = await fixture(options);
      if (rate !== undefined) await act('set-tax-rate', { taxType: 'OUTPUT', effectiveRate: rate });
      await f.settle(3);
      expect(await f.state('algapay_cash_correction')).toMatchObject({ state: 'blocked', reason });
      expect(await f.cashNote()).toBeUndefined();
      expect(await payments()).toHaveLength(1);
      if (bothBlocked) {
        expect(await f.state('algapay_spendable_credit')).toMatchObject({ state: 'blocked', reason });
        expect(await accountingWrites()).toEqual([]);
      } else {
        expect(await accountingWrites()).toEqual(['PUT CreditNotes']);
        expect((await notes()).map(note => Number(note.Total))).toEqual([50]);
      }
    }, 90_000);
  });
});
