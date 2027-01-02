import { fileURLToPath } from 'node:url';
import { hasPendingDirectCheckout, hasUnresolvedDirectCollection } from '@alga-psa/billing/services/directCollectionState';
import { listUnresolvedStripeCheckoutLinks } from '@alga-psa/billing/services/accountingSync/invoiceTerminalStatusHandlers';
import { createHash, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import knex, { type Knex } from 'knex';
import { NextRequest } from 'next/server';
import Stripe from 'stripe';
import { destroyAdminConnection } from '@alga-psa/db/admin';
import { EmulatorHost } from '@alga-psa/emulator-host';
import algapay from '@alga-psa/emulator-algapay';
import {
  AlgaPayClient,
  HostedUrlSchema,
  type AlgaPayRetryConfig,
  type Customer,
  type PaymentRequest,
} from '@alga-psa/shared/lib/algapay';
import { featureFlags } from '@alga-psa/core/server';
import { destroyTenantConnection, runWithTenant, type AlgapayPreferencesJson } from '@alga-psa/db';
import { publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import type { ChargeSavedPaymentMethodRequest, PaymentDetails, PaymentProvider, SavedPaymentMethodChargeResult } from '@alga-psa/types';

const authContext = vi.hoisted(() => ({
  tenant: '',
  userId: '00000000-0000-4000-8000-000000000001',
}));

const ownershipFault = vi.hoisted(() => ({
  enabled: false, enrollment: false, checkoutOnce: false, expirationLink: false, expirationLinkOnce: false,
  expirationCompletion: false, expirationFailureRecord: false,
}));

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    tenantDb: (...args: Parameters<typeof actual.tenantDb>) => {
      const scoped = actual.tenantDb(...args);
      if (!ownershipFault.enabled && !ownershipFault.enrollment && !ownershipFault.checkoutOnce &&
          !ownershipFault.expirationLink && !ownershipFault.expirationLinkOnce &&
          !ownershipFault.expirationCompletion && !ownershipFault.expirationFailureRecord) return scoped;
      const table = scoped.table.bind(scoped);
      scoped.table = ((name: string) => {
        const query = table(name);
        // Fail the real PostgreSQL ownership SELECT, including its hold subquery.
        if (ownershipFault.enabled && name === 'algapay_invoice_delegations as d') {
          return query.whereRaw('d.unavailable_credit_hold_lookup IS NULL');
        }
        if (ownershipFault.enrollment && name === 'billing_profile_autopay') {
          return query.whereRaw('unavailable_enrollment_lookup IS NULL');
        }
        if ((ownershipFault.expirationLink || ownershipFault.expirationLinkOnce) && name === 'invoice_payment_links') {
          ownershipFault.expirationLinkOnce = false;
          return query.whereRaw('unavailable_expiration_link_lookup IS NULL');
        }
        if (name === 'payment_webhook_events') {
          const update = query.update.bind(query);
          query.update = ((changes: { processing_status?: string }) => {
            if (ownershipFault.expirationCompletion && changes.processing_status === 'completed') {
              query.whereRaw('unavailable_expiration_completion IS NULL');
            }
            if (ownershipFault.expirationFailureRecord && changes.processing_status === 'failed') {
              query.whereRaw('unavailable_expiration_failure_record IS NULL');
            }
            return update(changes);
          }) as typeof query.update;
        }
        if (ownershipFault.checkoutOnce && name === 'invoice_payment_links as link') {
          ownershipFault.checkoutOnce = false;
          return query.whereRaw('link.unavailable_checkout_lookup IS NULL');
        }
        return query;
      }) as typeof scoped.table;
      return scoped;
    },
  };
});

function autopayIntentEvidence(tenant: string, request: Pick<ChargeSavedPaymentMethodRequest, 'amount' | 'currency' | 'customerId' | 'paymentMethodId' | 'invoiceId' | 'clientId' | 'billingProfileId' | 'attemptId'>, id: string) {
  return {
    id, status: 'succeeded', amount_received: request.amount, amount: request.amount,
    currency: request.currency.toLowerCase(), customer: request.customerId, payment_method: request.paymentMethodId,
    metadata: { tenant_id: tenant, invoice_id: request.invoiceId, client_id: request.clientId,
      billing_profile_id: request.billingProfileId, autopay_attempt_id: request.attemptId },
  };
}

const directPayment = vi.hoisted(() => ({
  prepareCharge: vi.fn(async () => undefined),
  charge: vi.fn(async (_input: ChargeSavedPaymentMethodRequest): Promise<SavedPaymentMethodChargeResult> => ({
    status: 'succeeded', paymentIntentId: 'pi_t022_synthetic',
  })),
  retrieveIntent: vi.fn(),
  autopayScope: vi.fn(async () => 'test-account-scope'),
  observeReservedIntent: vi.fn(),
  createLink: vi.fn(),
  reserveLink: vi.fn(),
  expireLink: vi.fn<NonNullable<PaymentProvider['expirePaymentLink']>>(),
  linkStatus: vi.fn<(id: string) => Promise<PaymentDetails | null>>(),
  verifiedUnused: vi.fn<(id: string) => Promise<PaymentDetails | null>>(),
}));

vi.mock('@enterprise/lib/payments', async () => ({
  PaymentService: (await import('../../../../ee/server/src/lib/payments/PaymentService')).PaymentService,
  createStripePaymentProvider: (await import('../../../../ee/server/src/lib/payments/StripePaymentProvider')).createStripePaymentProvider,
}));

vi.mock('../../../../ee/server/src/lib/payments/StripePaymentProvider', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../ee/server/src/lib/payments/StripePaymentProvider')>();
  const { StripePaymentProvider } = actual;
  return {
    ...actual,
    createStripePaymentProvider: () => ({
      parseWebhookEvent: StripePaymentProvider.prototype.parseWebhookEvent,
      mapPaymentIntentStatus: (StripePaymentProvider.prototype as any).mapPaymentIntentStatus,
      providerType: 'stripe',
      // The tenant's bound account and saved-method ownership have their own suites.
      getVerifiedAccountId: async () => 'acct_t022',
      verifyWebhookSignature: () => true,
      assertSavedPaymentMethodOwnership: async () => undefined,
      savedPaymentMethodStanding: async () => 'attached',
      createPaymentLink: directPayment.createLink,
      prepareCheckoutSession: async (request: { amount: number; currency: string; expiresAt: Date }) => ({
        customer: 'cus_t022_reserved_checkout',
        line_items: [{ price_data: { unit_amount: request.amount, currency: request.currency } }],
        expires_at: Math.floor(request.expiresAt.getTime() / 1000),
      }),
      submitReservedCheckout: directPayment.reserveLink,
      capabilities: () => ({ supportedCurrencies: ['USD'] }),
      expirePaymentLink: directPayment.expireLink,
      getPaymentLinkStatus: directPayment.linkStatus,
      getVerifiedUnusedCheckout: directPayment.verifiedUnused,
      getAutopayProviderScope: directPayment.autopayScope,
      observeReservedAutopayIntent: (...args: Parameters<InstanceType<typeof StripePaymentProvider>['observeReservedAutopayIntent']>) =>
        directPayment.observeReservedIntent.getMockImplementation()
          ? directPayment.observeReservedIntent(...args)
          : directPayment.retrieveIntent(args[0].request.attemptId),
      prepareSavedPaymentMethodCharge: async (input: ChargeSavedPaymentMethodRequest) => {
        await directPayment.prepareCharge();
        return () => directPayment.charge(input);
      },
      chargeSavedPaymentMethod: async (input: ChargeSavedPaymentMethodRequest, verifyAmount?: () => Promise<number | null>) => {
        await directPayment.prepareCharge();
        const amount = verifyAmount ? await verifyAmount() : input.amount;
        return amount === null ? null : directPayment.charge({ ...input, amount });
      },
      retrieveAttemptPaymentIntent: directPayment.retrieveIntent,
    }),
  };
});

vi.mock('@alga-psa/db/admin', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/db/admin')>(),
  // The webhook route discovers tenants through the admin connection.
  getAdminConnection: async () => db,
}));

// The real workflow tests point the activities at a time-skipping Temporal server.
const temporalTest = vi.hoisted(() => ({ client: undefined as unknown }));
vi.mock('../../../../ee/server/src/lib/temporal/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../ee/server/src/lib/temporal/client')>();
  return { ...actual, getTemporalClient: async () => temporalTest.client ?? actual.getTemporalClient() };
});

vi.mock('../../../../ee/server/src/lib/temporal/invoiceAutopay', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../ee/server/src/lib/temporal/invoiceAutopay')>(),
  startInvoiceAutopay: async () => undefined,
  signalInvoiceAutopay: async () => true,
  signalProfileAutopayChanged: async () => undefined,
}));

vi.mock('@alga-psa/event-bus/publishers', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/event-bus/publishers')>(),
  publishWorkflowEvent: vi.fn(async () => undefined),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: (...args: any[]) => unknown) => (...args: any[]) =>
    action({ user_id: authContext.userId }, { tenant: authContext.tenant }, ...args),
  getSession: vi.fn(async () => null),
  AuthenticationError: class AuthenticationError extends Error {},
}));

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: vi.fn(async () => true),
}));

const sendInvoiceEmail = vi.hoisted(() => vi.fn(() => { throw new Error('Unexpected amount-bearing email'); }));
vi.mock('@alga-psa/email', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/email')>(),
  TenantEmailService: { getInstance: () => ({ sendEmail: sendInvoiceEmail }) },
}));

import {
  AlgaPayConnectionService,
  AlgaPaySyncEngine,
  ALGAPAY_FEATURE_FLAG,
  ALGAPAY_OPERATION_PAYMENT_REQUEST_PUBLISH,
  createAlgaPayExternalReferenceResolver,
  createAlgaPaySyncHandlerRegistry,
  createKnexAlgaPayConnectionStore,
  createKnexAlgaPaySyncStore,
  deriveAlgaPayCustomerRef,
  deriveAlgaPayInvoiceExternalRef,
  guardAlgaPayDelegatedInvoiceMutationInTx,
  recoverAlgaPayInvoiceCredit,
  registerAlgaPayConfirmationHandlers,
  registerAlgaPayPublishHandlers,
  type AlgaPaySecretStore,
  type AlgaPayServerConfig,
} from '@alga-psa/billing/services/algapay';
import { resolveInvoiceCollectionOwner } from '@alga-psa/billing/services/invoiceCollectionOwner';
import { finalizeInvoiceWithKnex } from '@alga-psa/billing/actions/invoiceModification';
import { withdrawAlgaPayInvoiceDelegationAction } from '@alga-psa/billing/actions/algapayDelegationActions';
import { getInvoiceEmailLinkContext } from '@alga-psa/billing/actions/invoiceEmailLinkContext';
import { sendInvoiceEmailAction } from '@alga-psa/billing/actions/invoiceJobActions';
import { resolveInitialInvoiceEmailBalance } from '@alga-psa/billing/services/algapay/invoiceDeliveryService';
import { issuePaymentLinkToken } from '@alga-psa/billing/lib/payments/paymentLinkToken';
import { resolvePayLink } from '@alga-psa/billing/actions/payLinkResolver';
import { getInvoicePaymentLinkAction } from '@alga-psa/billing/actions/invoicePaymentLinkActions';
import { interruptStripeCheckoutRead, loseStripeCheckoutReadOwner } from '../../../test-utils/interruptStripeCheckoutRead';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { describeWithDb } from '../../../test-utils/requireDb';
import { readAlgaPayPollHandle } from '../../../test-utils/algapay';
import { createClient, createTenant, createUser } from '../../../test-utils/testDataFactory';
import { getSecret } from '../../lib/utils/getSecret';

/**
 * Migrated PostgreSQL + S1 AlgaPay sandbox simulator integration tests for Slice S7
 * (plan pl-9b55ce36, feature F006, test T002).
 *
 * Proves T002 end-to-end on an Essentials (CE) setup with NO public PSA origin:
 *  - Transactional rollback when a failure occurs after delegation/outbox insertion leaves
 *    the invoice draft with 0 delegation rows, 0 outbox rows, and 0 remote simulator calls.
 *  - Atomic finalization records exactly 1 delegation row (`state: 'pending'`, `hosted_url: null`)
 *    and 1 outbox command (`payment_request.publish`) with zero remote calls inside the DB tx.
 *  - Pending state while provisioning lags surfaces `paymentLinkPending: true` and
 *    `algapay-provisioning-pending` without ever substituting a direct Stripe Checkout URL.
 *  - Lost-response fault (`destroy`) on `POST /v1/payment-requests` retries with the exact same
 *    `Idempotency-Key` and produces 1 published balance + 1 revocable `hosted_url` returned from
 *    email context and copy-link action with NO public PSA origin configured.
 *  - Snapshot repair reconciles `hosted_url` using the opaque `externalReferenceResolver`.
 *  - Excludes drafts, void/cancelled, paid, zero-balance, credit-note (negative total), check,
 *    offline `bank_transfer`, and direct-pinned invoices.
 *  - Evaluates MSP -> client -> billing profile -> invoice precedence strictly and keeps online
 *    `ach_debit` distinct from offline `bank_transfer`.
 *  - Enforces sharing consent: minimum summary by default (omits contact, summary, pdf_transfer,
 *    and line items); separate opt-ins for contact, description, and capability-gated PDF transfer.
 *  - Feature flag `alga-pay` off preserves exact pre-S7 behavior (0 delegations/outbox rows,
 *    existing link behavior).
 *
 * Run: npx vitest run --root server src/test/integration/algapayInvoiceFinalization.integration.test.ts
 */

wireLocalTestDbEnv();
const describeDb = await describeWithDb();
const databaseName = `algapay_s7_t002_${randomUUID().replaceAll('-', '')}`;
let db: Knex;
let host: EmulatorHost;
let controlUrl: string;
let apiBaseUrl: string;

const CONFIG: AlgaPayServerConfig = {
  environment: 'sandbox',
  installationId: 's7-t002-essentials-appliance',
};

const savedEnv: Record<string, string | undefined> = {};

function setEnv(key: string, value: string | undefined) {
  if (!(key in savedEnv)) {
    savedEnv[key] = process.env[key];
  }
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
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

interface DraftInvoiceOptions {
  clientId?: string;
  billingProfileId?: string | null;
  totalAmount?: number;
  subtotal?: number;
  creditApplied?: number;
  currencyCode?: string;
  status?: string;
  invoiceType?: string;
  paymentMethod?: string | null;
  prepaymentDescription?: string | null;
  poNumber?: string | null;
  algapayPreferences?: AlgapayPreferencesJson | null;
  invoiceNumber?: string;
}

async function seedDraftInvoice(
  tenant: string,
  opts: DraftInvoiceOptions = {},
): Promise<{ invoiceId: string; clientId: string; invoiceNumber: string }> {
  const clientId =
    opts.clientId ?? (await createClient(db, tenant, `T002 Client ${randomUUID().slice(0, 6)}`));
  const invoiceId = randomUUID();
  const invoiceNumber = opts.invoiceNumber ?? `INV-${invoiceId.slice(0, 8).toUpperCase()}`;
  const totalAmount = opts.totalAmount ?? 17500;
  const subtotal = opts.subtotal ?? totalAmount;

  await db('invoices').insert({
    tenant,
    invoice_id: invoiceId,
    invoice_number: invoiceNumber,
    invoice_date: host.clock.now(),
    due_date: new Date(host.clock.now().getTime() + 14 * 24 * 60 * 60 * 1000),
    subtotal,
    tax: 0,
    total_amount: totalAmount,
    credit_applied: opts.creditApplied ?? 0,
    status: opts.status ?? 'draft',
    finalized_at: null,
    is_manual: false,
    is_prepayment: false,
    invoice_type: opts.invoiceType ?? 'standard',
    client_id: clientId,
    billing_profile_id: opts.billingProfileId ?? null,
    currency_code: opts.currencyCode ?? 'USD',
    tax_source: 'internal',
    payment_method: opts.paymentMethod ?? null,
    prepayment_description: opts.prepaymentDescription ?? null,
    po_number: opts.poNumber ?? null,
    algapay_preferences: opts.algapayPreferences ? JSON.stringify(opts.algapayPreferences) : null,
  });

  return { invoiceId, clientId, invoiceNumber };
}

async function seedBillingProfile(
  tenant: string,
  clientId: string,
  overrides: {
    name?: string;
    isDefault?: boolean;
    billToName?: string | null;
    billingEmail?: string | null;
    preferredPaymentMethod?: string | null;
    algapayPreferences?: AlgapayPreferencesJson | null;
  } = {},
): Promise<string> {
  const billingProfileId = randomUUID();
  await db('client_billing_profiles').insert({
    tenant,
    billing_profile_id: billingProfileId,
    client_id: clientId,
    name: overrides.name ?? 'Primary Billing Profile',
    is_default: overrides.isDefault ?? true,
    is_system_managed_default: false,
    is_active: true,
    bills_separately: false,
    bill_to_name: overrides.billToName ?? null,
    billing_email: overrides.billingEmail ?? null,
    preferred_payment_method: overrides.preferredPaymentMethod ?? null,
    algapay_preferences: overrides.algapayPreferences
      ? JSON.stringify(overrides.algapayPreferences)
      : null,
  });
  return billingProfileId;
}

describeDb('AlgaPay Slice S7 / T002 — invoice finalization publication & hosted link (migrated PostgreSQL + S1 simulator)', () => {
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

  function makeEngine(options?: {
    resolvePdfTransfer?: Parameters<typeof registerAlgaPayPublishHandlers>[1] extends infer D
      ? D extends { resolvePdfTransfer?: infer R }
        ? R
        : never
      : never;
  }) {
    const registry = registerAlgaPayPublishHandlers(createAlgaPaySyncHandlerRegistry(), {
      resolvePdfTransfer: options?.resolvePdfTransfer,
    });
    registerAlgaPayConfirmationHandlers(registry);
    return new AlgaPaySyncEngine({
      store: syncStore,
      secrets: secrets.store,
      config: CONFIG,
      registry,
      recoverInvoiceCredit: (tenant, now) => recoverAlgaPayInvoiceCredit(db, tenant, now),
      clock: () => host.clock.now(),
      rng: () => 0.5,
      clientFactory: makeClientFactory(),
      externalReferenceResolver: createAlgaPayExternalReferenceResolver(CONFIG),
      outboxPolicy: {
        baseDelayMs: 5_000,
        maxDelayMs: 60_000,
        jitterRatio: 0.25,
        leaseDurationMs: 60_000,
      },
    });
  }

  async function connectTenant(
    tenant: string,
    approveOptions: {
      merchant?: {
        merchant_id?: string;
        display_name?: string;
        country?: string;
        supported_currencies?: string[];
      };
      enabledCapabilities?: {
        ach_debit?: boolean;
        card?: boolean;
        pdf_transfer?: boolean;
        autopay?: boolean;
      };
    } = {},
  ): Promise<{ connectionId: string; remoteConnectionId: string }> {
    const started = await connService.start(tenant);
    const connId = started.view.connectionId;
    const handle = await readAlgaPayPollHandle(secrets.store, tenant, connId);
    await control('algapay/actions/approve-onboarding', {
      pollHandle: handle,
      ...(approveOptions.merchant ? { merchant: approveOptions.merchant } : {}),
      ...(approveOptions.enabledCapabilities
        ? { enabledCapabilities: approveOptions.enabledCapabilities }
        : {}),
    });
    await connService.poll(tenant, connId);
    const row = await db('algapay_connections')
      .where({ tenant, connection_id: connId })
      .first();
    return {
      connectionId: connId,
      remoteConnectionId: row.capabilities.remote_connection_id as string,
    };
  }

  beforeAll(async () => {
    db = await createTestDbConnection({ databaseName, runSeeds: false });
    host = new EmulatorHost({
      emulators: [algapay],
      controlPort: 0,
      ports: { algapay: 0 },
      seed: 702,
    });
    const started = await host.start();
    controlUrl = `http://127.0.0.1:${started.controlPort}`;
    apiBaseUrl = `http://127.0.0.1:${started.ports.algapay}/v1`;

    // Essentials (CE) appliance with NO public PSA origin configured.
    setEnv('EDITION', 'community');
    setEnv('NEXT_PUBLIC_EDITION', 'community');
    setEnv('NEXTAUTH_URL', undefined);
    setEnv('APPLICATION_URL', undefined);
    setEnv('NEXT_PUBLIC_BASE_URL', undefined);
    setEnv('HOST', undefined);
    setEnv('ALGAPAY_ENVIRONMENT', CONFIG.environment);
    setEnv('ALGAPAY_INSTALLATION_ID', CONFIG.installationId);
    setEnv('ALGAPAY_BASE_URL', apiBaseUrl);
    // Point shared @alga-psa/db pool (used by getInvoicePaymentLinkAction) at this migrated test DB
    // using app_user credentials wired by wireLocalTestDbEnv().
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
    featureFlags.clearCache();
    featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, true);
    await control('algapay/faults/lost-response/disarm').catch(() => undefined);
    await control('algapay/faults/operation-fault/disarm').catch(() => undefined);
    await control('algapay/faults/event-anomaly/disarm').catch(() => undefined);
  });

  afterAll(async () => {
    featureFlags.clearOverride(ALGAPAY_FEATURE_FLAG);
    featureFlags.clearCache();
    await destroyTenantConnection().catch(() => undefined);
    await destroyAdminConnection();
    restoreEnv();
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

  async function seedCreditInvoice(tenant: string, options: {
    credit?: number;
    creditApplied?: number;
    netPaid?: number;
    profile?: boolean;
  } = {}) {
    const { invoiceId, clientId } = await seedDraftInvoice(tenant, {
      totalAmount: 50_000,
      creditApplied: options.creditApplied,
    });
    const profileId = options.profile ? await seedBillingProfile(tenant, clientId) : null;
    if (profileId) {
      await db('invoices').where({ tenant, invoice_id: invoiceId })
        .update({ billing_profile_id: profileId });
    }
    await db('invoice_charges').insert({
      tenant, invoice_id: invoiceId, description: 'Managed services', quantity: 1,
      unit_price: 50_000, total_price: 50_000, net_amount: 50_000, tax_rate: 0, is_manual: true,
    });
    for (const amount of options.netPaid ? [options.netPaid + 1_000, -1_000] : []) {
      await db('invoice_payments').insert({
        tenant, payment_id: randomUUID(), invoice_id: invoiceId, amount,
        payment_date: host.clock.now(), payment_method: 'manual',
      });
    }
    const credit = options.credit ?? 5_000;
    const creditId = randomUUID();
    if (credit > 0) {
      const transactionId = randomUUID();
      await db('transactions').insert({
        tenant, transaction_id: transactionId, client_id: clientId,
        billing_profile_id: profileId, amount: credit, type: 'credit_issuance',
        status: 'completed', description: 'Synthetic account credit', currency_code: 'USD',
      });
      await db('credit_tracking').insert({
        tenant, credit_id: creditId, client_id: clientId, billing_profile_id: profileId,
        transaction_id: transactionId, amount: credit, remaining_amount: credit,
        currency_code: 'USD', is_expired: false,
      });
    }
    return { invoiceId, clientId, creditId, profileId };
  }

  async function seedAutopayAuthorization(
    tenant: string, connectionId: string, clientId: string, billingProfileId: string,
  ) {
    await db('algapay_billing_profile_authorizations').insert({
      tenant,
      connection_id: connectionId,
      billing_profile_id: billingProfileId,
      client_id: clientId,
      customer_reference: deriveAlgaPayCustomerRef(CONFIG, tenant, { billingProfileId, clientId }),
      authorization_reference: 'auth_t022',
      consent_status: 'active',
      method: 'card',
      currency_code: 'USD',
      max_amount_minor: 50_000,
      schedule_timing: 'finalization',
      advance_notice_days: 0,
    });
  }

  async function readRequests(connectionId: string) {
    return (await stateView<Array<PaymentRequest & { connection_id: string }>>('payment-requests'))
      .filter((request) => request.connection_id === connectionId);
  }

  it('T022 holds checkout and confirmation through DB failures, then publishes $450 exactly once', async () => {
    const tenant = await createTenant(db, 'T022 recovery');
    authContext.tenant = tenant;
    const { connectionId, remoteConnectionId } = await connectTenant(tenant, {
      enabledCapabilities: { card: true, autopay: true },
    });
    const { invoiceId, clientId, creditId, profileId } = await seedCreditInvoice(tenant, { profile: true });
    const engine = makeEngine();
    await seedAutopayAuthorization(tenant, connectionId, clientId, profileId!);

    // Commit the real finalization with the fast path unavailable. This is the
    // persisted state left by a process interruption immediately after commit.
    await db.transaction((trx) => finalizeInvoiceWithKnex(invoiceId, trx, tenant, null));
    const invoice = () => db('invoices').where({ tenant, invoice_id: invoiceId }).first();
    const command = () => db('algapay_command_outbox').where({
      tenant, operation: ALGAPAY_OPERATION_PAYMENT_REQUEST_PUBLISH,
    }).first();
    const delegation = () => db('algapay_invoice_delegations').where({ tenant, invoice_id: invoiceId }).first();
    const allocations = () => db('credit_allocations').where({ tenant, invoice_id: invoiceId });
    const tracking = () => db('credit_tracking').where({ tenant, credit_id: creditId }).first();

    async function expectHeld() {
      expect(await command()).toMatchObject({ status: 'held_for_credit', attempt_count: 0 });
      expect((await command()).payload).not.toHaveProperty('amount');
      expect(await delegation()).toMatchObject({ pending_amount_minor: null, hosted_url: null });
      expect(Number((await invoice()).credit_applied)).toBe(0);
      expect(Number((await tracking()).remaining_amount)).toBe(5_000);
      expect(await allocations()).toHaveLength(0);
      expect(await engine.dispatchOutbox(tenant, connectionId)).toMatchObject({ claimed: 0 });
      await engine.pollEvents(tenant, connectionId);
      expect(await readRequests(remoteConnectionId)).toHaveLength(0);
      expect(await db('algapay_attempt_reservations').where({ tenant })).toHaveLength(0);
      expect(await db('algapay_command_outbox').where({ tenant }).where('operation', 'like', 'confirmation.%'))
        .toHaveLength(0);
      expect(await getInvoicePaymentLinkAction(invoiceId)).toMatchObject({ reason: 'algapay-provisioning-pending' });
      const email = await getInvoiceEmailLinkContext(tenant, await invoice(), { knex: db });
      expect(email.paymentLinkPending).toBe(true);
      expect(email.paymentUrl).toBeUndefined();
    }

    await expectHeld();
    expect(await resolveInvoiceCollectionOwner({
      tenantId: tenant, invoiceId, purpose: 'autopay', knex: db,
      deps: { hasDirectMandate: async () => true },
    })).toMatchObject({ owner: 'algapay' });
    await expect(control('algapay/actions/request-confirmation', {
      connectionId: remoteConnectionId, requestId: 'unpublished_t022',
    })).rejects.toThrow(/not found/i);

    // Fail the real policy and credit SELECTs independently in this isolated DB.
    for (const table of ['client_billing_settings', 'credit_tracking']) {
      await db.schema.renameTable(table, `${table}_t022_unavailable`);
      try {
        await recoverAlgaPayInvoiceCredit(db, tenant, host.clock.now());
        expect(await command()).toMatchObject({ last_error_code: 'automatic_credit_resolution_failed' });
      } finally {
        await db.schema.renameTable(`${table}_t022_unavailable`, table);
      }
      await expectHeld();
      host.clock.advance(60_001);
    }

    // Interrupt after the debit from the available credit row, and again after
    // the ledger allocation has been written at the publish-release boundary.
    for (const [table, predicate] of [
      ['credit_tracking', 'NEW.remaining_amount < OLD.remaining_amount'],
      ['algapay_command_outbox', "OLD.status = 'held_for_credit' AND NEW.status = 'pending'"],
    ]) {
      await db.raw(`
        CREATE FUNCTION fail_t022_credit_resolution() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'T022 interrupted credit resolution'; END; $$;
      `);
      await db.raw(`
        CREATE TRIGGER fail_t022 AFTER UPDATE ON ${table}
        FOR EACH ROW WHEN (${predicate}) EXECUTE FUNCTION fail_t022_credit_resolution();
      `);
      try {
        await recoverAlgaPayInvoiceCredit(db, tenant, host.clock.now());
        expect(await command()).toMatchObject({ last_error_code: 'automatic_credit_resolution_failed' });
        await expectHeld();
      } finally {
        await db.raw('DROP TRIGGER fail_t022 ON ??', [table]);
        await db.raw('DROP FUNCTION fail_t022_credit_resolution()');
      }
      host.clock.advance(60_001);
    }

    await Promise.all([
      recoverAlgaPayInvoiceCredit(db, tenant, host.clock.now()),
      recoverAlgaPayInvoiceCredit(db, tenant, host.clock.now()),
    ]);
    expect(Number((await invoice()).credit_applied)).toBe(5_000);
    expect(Number((await tracking()).remaining_amount)).toBe(0);
    const committedAllocations = await allocations();
    expect(committedAllocations.map((row) => Number(row.amount))).toEqual([5_000]);
    expect(Number((await delegation()).pending_amount_minor)).toBe(45_000);
    expect(await command()).toMatchObject({
      status: 'pending', payload: { amount: 45_000, collection_mode: 'automatic' },
    });
    expect(await readRequests(remoteConnectionId)).toHaveLength(0);

    // A fresh worker starts after local commit and resumes from the net command.
    const restarted = makeEngine();
    await Promise.all([
      restarted.runTenantSync(tenant),
      engine.dispatchOutbox(tenant, connectionId),
    ]);
    const requests = await readRequests(remoteConnectionId);
    expect(requests).toHaveLength(1);
    const [request] = requests;
    expect(request.amount_remaining).toBe(45_000);
    expect(await allocations()).toEqual(committedAllocations);
    const link = (await delegation()).hosted_url;
    expect(HostedUrlSchema.parse(link)).toBe(link);
    expect(await getInvoicePaymentLinkAction(invoiceId)).toEqual({ url: link });
    expect((await getInvoiceEmailLinkContext(tenant, await invoice(), { knex: db })).paymentUrl).toBe(link);

    await expect(control('algapay/actions/start-guest-checkout', {
      connectionId: remoteConnectionId, requestId: request.request_id, amount: 50_000,
    })).rejects.toThrow(/between 1 and 45000/i);
    const checkout = await control('algapay/actions/start-guest-checkout', {
      connectionId: remoteConnectionId, requestId: request.request_id,
    });
    expect(checkout.attempt.amount).toBe(45_000);
    await control('algapay/actions/fail-collection-attempt', {
      connectionId: remoteConnectionId, attemptId: checkout.attempt.attempt_id,
      failureCode: 'test_checkout_closed',
    });
    const { attempt } = await control('algapay/actions/request-confirmation', {
      connectionId: remoteConnectionId, requestId: request.request_id,
    });
    expect(attempt.amount).toBe(45_000);
    await restarted.pollEvents(tenant, connectionId);
    expect(await db('algapay_command_outbox').where({ tenant, operation: 'confirmation.approve' }).first())
      .toBeDefined();
    expect(Number((await db('algapay_attempt_reservations').where({ tenant }).first()).amount_minor))
      .toBe(45_000);
    expect(await restarted.dispatchOutbox(tenant, connectionId)).toMatchObject({ succeeded: 1 });
    expect(await db('algapay_attempt_reservations').where({ tenant }).first()).toMatchObject({
      status: 'confirmed',
    });
  });

  it('recovers automatic credit after staff withdraws the unpublished payment request', async () => {
    const tenant = await createTenant(db, 'T022 staff withdrawal');
    authContext.tenant = tenant;
    authContext.userId = await createUser(db, tenant);
    const { connectionId, remoteConnectionId } = await connectTenant(tenant, {
      enabledCapabilities: { card: true },
    });
    const { invoiceId } = await seedCreditInvoice(tenant);
    await db.transaction((trx) => finalizeInvoiceWithKnex(invoiceId, trx, tenant, null));

    await expect(withdrawAlgaPayInvoiceDelegationAction({ invoiceId, reason: 'Stop online collection' }))
      .resolves.toMatchObject({ summary: { state: 'withdrawn', pendingBalanceMinor: null } });
    expect(await db('algapay_command_outbox').where({ tenant }).first())
      .toMatchObject({ status: 'held_for_credit' });
    await makeEngine().runTenantSync(tenant);

    expect(await db('algapay_command_outbox').where({ tenant }).first())
      .toMatchObject({ status: 'cancelled', last_error_code: 'withdrawn_before_publish' });
    expect(await db('algapay_invoice_delegations').where({ tenant }).first())
      .toMatchObject({ state: 'withdrawn', coordination_state: { initial_credit_resolved: true } });
    const allocations = await db('credit_allocations').where({ tenant, invoice_id: invoiceId });
    expect(allocations.map(({ amount }) => Number(amount))).toEqual([5_000]);
    expect(await makeEngine().dispatchOutbox(tenant, connectionId)).toMatchObject({ claimed: 0 });
    expect(await readRequests(remoteConnectionId)).toHaveLength(0);
  });

  it('recovers held credit after disconnection and an outside partial payment', async () => {
    const tenant = await createTenant(db, 'T022 disconnected recovery');
    authContext.tenant = tenant;
    const { connectionId } = await connectTenant(tenant, { enabledCapabilities: { card: true } });
    const { invoiceId } = await seedCreditInvoice(tenant);
    await db.transaction((trx) => finalizeInvoiceWithKnex(invoiceId, trx, tenant, null));
    await connService.revoke(tenant, connectionId);

    await db.transaction(async (trx) => {
      await trx('invoices').where({ tenant, invoice_id: invoiceId }).forUpdate().first();
      const paymentId = randomUUID();
      await expect(guardAlgaPayDelegatedInvoiceMutationInTx({
        trx, tenant, invoiceId, mutationKind: 'outside_payment', totalAmount: 50_000,
        creditApplied: 0, totalPaid: 10_000,
        outsidePayment: { paymentId, method: 'manual', amountMinor: 10_000 },
      })).resolves.toMatchObject({ allowed: true, pendingAmountMinor: null });
      await trx('invoice_payments').insert({
        tenant, payment_id: paymentId, invoice_id: invoiceId, amount: 10_000,
        payment_date: host.clock.now(), payment_method: 'manual',
      });
    });
    await makeEngine().runTenantSync(tenant);
    const allocations = await db('credit_allocations').where({ tenant, invoice_id: invoiceId });
    expect(allocations.map(({ amount }) => Number(amount))).toEqual([5_000]);
    expect(await db('algapay_command_outbox').where({ tenant }).first()).toMatchObject({
      status: 'pending', attempt_count: 0, payload: { amount: 35_000 },
    });
  });

  it.each([
    { label: 'automatic application disabled', credit: 5_000, available: 5_000, applied: 0, collectible: 50_000 },
    { label: 'tenant disabled with client override', credit: 5_000, available: 0, applied: 5_000, collectible: 45_000 },
    { label: 'credit only in another currency', credit: 5_000, available: 5_000, applied: 0, collectible: 50_000 },
    { label: 'service excluded by policy', credit: 5_000, available: 5_000, applied: 0, collectible: 50_000 },
    { label: 'credit covers invoice', credit: 50_000, available: 0, applied: 50_000, collectible: 0 },
    { label: 'recorded payments and credits', credit: 5_000, available: 2_000, applied: 3_000, collectible: 0 },
    { label: 'skipAutoApply', credit: 5_000, available: 5_000, applied: 0, collectible: 50_000 },
    { label: 'flag disabled', credit: 5_000, available: 0, applied: 5_000, collectible: 0 },
  ])('T022 $label', async ({ label, credit, available, applied, collectible }) => {
    const tenant = await createTenant(db, `T022 ${label}`);
    authContext.tenant = tenant;
    const { connectionId, remoteConnectionId } = await connectTenant(tenant);
    const hasPriorPayments = label === 'recorded payments and credits';
    const { invoiceId, clientId, creditId, profileId } = await seedCreditInvoice(tenant, {
      credit,
      profile: label === 'credit covers invoice',
      creditApplied: hasPriorPayments ? 2_000 : 0,
      netPaid: hasPriorPayments ? 45_000 : 0,
    });
    if (label === 'automatic application disabled' || label === 'tenant disabled with client override') {
      await db('default_billing_settings').insert({ tenant, credit_auto_apply_enabled: false });
    }
    if (label === 'tenant disabled with client override') {
      await db('client_billing_settings').insert({
        tenant, client_id: clientId, credit_auto_apply_enabled: true,
        zero_dollar_invoice_handling: 'generate', suppress_zero_dollar_invoices: false,
        has_external_credit: false,
      });
    }
    if (profileId) await seedAutopayAuthorization(tenant, connectionId, clientId, profileId);
    if (label === 'service excluded by policy') {
      await db('default_billing_settings').insert({
        tenant, credit_service_type_restriction_mode: 'restricted',
        credit_eligible_service_type_ids: JSON.stringify([randomUUID()]),
      });
    }
    if (label === 'credit only in another currency') {
      await db('credit_tracking').where({ tenant, credit_id: creditId }).update({ currency_code: 'EUR' });
    }
    if (label === 'flag disabled') featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
    expect((await finalizeInvoiceWithKnex(invoiceId, db, tenant, null, {
      skipAutoApply: label === 'skipAutoApply',
    })).warnings).toEqual([]);
    expect(Number((await db('credit_tracking').where({ tenant, credit_id: creditId }).first()).remaining_amount))
      .toBe(available);
    const rows = await db('credit_allocations').where({ tenant, invoice_id: invoiceId });
    expect(rows.map((row) => Number(row.amount))).toEqual(applied > 0 ? [applied] : []);
    await makeEngine().dispatchOutbox(tenant, connectionId);
    expect((await readRequests(remoteConnectionId)).map((request) => request.amount_remaining))
      .toEqual(collectible > 0 ? [collectible] : []);
    if (profileId) {
      expect(await db('algapay_billing_profile_authorizations').where({ tenant }).first()).toMatchObject({
        next_attempt_at: null,
      });
      expect(await db('algapay_attempt_reservations').where({ tenant })).toHaveLength(0);
    }
    if (label === 'flag disabled') {
      expect(await db('algapay_command_outbox').where({ tenant })).toHaveLength(0);
      expect(await db('algapay_invoice_delegations').where({ tenant })).toHaveLength(0);
    }
  });

  it('T002 core: rolls back cleanly on tx failure, records 1 delegation + 1 outbox with 0 remote calls in tx, surfaces pending while lagging, retries lost-response to 1 balance + hosted_url with no public PSA origin, and repairs via snapshot', async () => {
    const tenant = await createTenant(db, `T002 Core ${randomUUID().slice(0, 6)}`);
    authContext.tenant = tenant;
    const { connectionId, remoteConnectionId } = await connectTenant(tenant, {
      merchant: { supported_currencies: ['USD', 'EUR'] },
      enabledCapabilities: { ach_debit: true, card: true, pdf_transfer: false },
    });

    // 1. Transactional rollback: fail at writeInvoiceAudit AFTER delegation + outbox insertion.
    const rollbackDraft = await seedCreditInvoice(tenant);

    await db.raw(`
      CREATE OR REPLACE FUNCTION fail_audit_for_t002_rollback()
      RETURNS trigger AS $$
      BEGIN
        IF NEW.record_id = '${rollbackDraft.invoiceId}' THEN
          RAISE EXCEPTION 'simulated_audit_failure_after_algapay_write';
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
    `);
    await db.raw(`
      CREATE TRIGGER trg_fail_audit_t002
      BEFORE INSERT ON audit_logs
      FOR EACH ROW EXECUTE FUNCTION fail_audit_for_t002_rollback();
    `);

    try {
      await expect(
        finalizeInvoiceWithKnex(rollbackDraft.invoiceId, db, tenant, null, {
          internalValidation: true,
        }),
      ).rejects.toThrow(/simulated_audit_failure_after_algapay_write/);
    } finally {
      await db.raw('DROP TRIGGER IF EXISTS trg_fail_audit_t002 ON audit_logs');
      await db.raw('DROP FUNCTION IF EXISTS fail_audit_for_t002_rollback()');
    }

    const rolledBackInvoice = await db('invoices')
      .where({ tenant, invoice_id: rollbackDraft.invoiceId })
      .first();
    expect(rolledBackInvoice.status).toBe('draft');
    expect(rolledBackInvoice.finalized_at).toBeNull();
    expect(
      await db('algapay_invoice_delegations').where({ tenant, invoice_id: rollbackDraft.invoiceId }),
    ).toHaveLength(0);
    expect(await db('algapay_command_outbox').where({ tenant })).toHaveLength(0);
    expect(await db('credit_allocations').where({ tenant, invoice_id: rollbackDraft.invoiceId })).toHaveLength(0);
    expect(Number((await db('credit_tracking').where({ tenant, credit_id: rollbackDraft.creditId }).first())
      .remaining_amount)).toBe(5_000);
    const reqsAfterRollback = (
      await stateView<Array<PaymentRequest & { connection_id: string }>>('payment-requests')
    ).filter((r) => r.connection_id === remoteConnectionId);
    expect(reqsAfterRollback).toHaveLength(0);

    // 2. Atomic finalization of an eligible positive non-USD invoice: 1 delegation, 1 outbox, 0 remote calls in tx.
    const { invoiceId, clientId, invoiceNumber } = await seedDraftInvoice(tenant, {
      totalAmount: 31250,
      creditApplied: 1250, // net balance due = 30000 minor units
      currencyCode: 'EUR',
    });

    await finalizeInvoiceWithKnex(invoiceId, db, tenant, null, { internalValidation: true });

    const finalizedInvoice = await db('invoices').where({ tenant, invoice_id: invoiceId }).first();
    expect(finalizedInvoice.status).toBe('sent');
    expect(finalizedInvoice.finalized_at).not.toBeNull();

    const delegations = await db('algapay_invoice_delegations').where({
      tenant,
      invoice_id: invoiceId,
    });
    expect(delegations).toHaveLength(1);
    expect(delegations[0]).toMatchObject({
      connection_id: connectionId,
      state: 'pending',
      revision: 1,
      remote_request_id: null,
      hosted_url: null,
    });

    const outboxRows = await db('algapay_command_outbox').where({
      tenant,
      delegation_id: delegations[0].delegation_id,
    });
    expect(outboxRows).toHaveLength(1);
    expect(outboxRows[0]).toMatchObject({
      operation: ALGAPAY_OPERATION_PAYMENT_REQUEST_PUBLISH,
      status: 'pending',
      attempt_count: 0,
    });
    const originalIdempotencyKey = outboxRows[0].idempotency_key as string;

    // Zero remote simulator calls inside the finalization transaction!
    const reqsBeforeSync = (
      await stateView<Array<PaymentRequest & { connection_id: string }>>('payment-requests')
    ).filter((r) => r.connection_id === remoteConnectionId);
    expect(reqsBeforeSync).toHaveLength(0);

    // 3. Pending state while provisioning lags (NO public PSA origin, NO Stripe fallback).
    const pendingEmailCtx = await getInvoiceEmailLinkContext(tenant, finalizedInvoice, { knex: db });
    expect(pendingEmailCtx.portalUrl).toBeUndefined();
    expect(pendingEmailCtx.paymentUrl).toBeUndefined();
    expect(pendingEmailCtx.paymentLinkPending).toBe(true);

    const pendingCopyLink = await getInvoicePaymentLinkAction(invoiceId);
    expect(pendingCopyLink).toMatchObject({ reason: 'algapay-provisioning-pending' });

    // 4. Lost-response fault on first POST /v1/payment-requests -> retry with identical Idempotency-Key -> 1 balance + hosted_url.
    const engine = makeEngine();
    await control('algapay/faults/lost-response/arm', {
      operation: 'POST /payment-requests',
      mode: 'destroy',
      remaining: 1,
    });

    const tick1 = await engine.dispatchOutbox(tenant, connectionId);
    expect(tick1).toMatchObject({ claimed: 1, retried: 1, succeeded: 0 });

    const afterLostCmd = await db('algapay_command_outbox')
      .where({ tenant, command_id: outboxRows[0].command_id })
      .first();
    expect(afterLostCmd.status).toBe('pending');
    expect(afterLostCmd.attempt_count).toBe(1);
    expect(afterLostCmd.idempotency_key).toBe(originalIdempotencyKey);

    // Advance past backoff and replay the exact same outbox command + Idempotency-Key.
    host.clock.advance(10_000);
    const tick2 = await engine.dispatchOutbox(tenant, connectionId);
    expect(tick2).toMatchObject({ claimed: 1, succeeded: 1, retried: 0 });

    const remoteReqs = (
      await stateView<Array<PaymentRequest & { connection_id: string }>>('payment-requests')
    ).filter((r) => r.connection_id === remoteConnectionId);
    expect(remoteReqs).toHaveLength(1);
    expect(remoteReqs[0]).toMatchObject({
      external_reference: deriveAlgaPayInvoiceExternalRef(CONFIG, tenant, invoiceId),
      customer_reference: deriveAlgaPayCustomerRef(CONFIG, tenant, { clientId, billingProfileId: null }),
      display_reference: invoiceNumber,
      amount: 30000,
      currency: 'EUR',
      revision: 1,
      state: 'open',
      summary: null,
      contact: null,
      pdf_transfer: null,
    });
    expect(HostedUrlSchema.safeParse(remoteReqs[0].hosted_url).success).toBe(true);

    const updatedDelegation = await db('algapay_invoice_delegations')
      .where({ tenant, delegation_id: delegations[0].delegation_id })
      .first();
    expect(updatedDelegation.remote_request_id).toBe(remoteReqs[0].request_id);
    expect(updatedDelegation.hosted_url).toBe(remoteReqs[0].hosted_url);
    expect(updatedDelegation.state).toBe('open');

    // 5. Read seams return the exact hosted_url even with NO public PSA origin configured.
    const readyEmailCtx = await getInvoiceEmailLinkContext(tenant, finalizedInvoice, { knex: db });
    expect(readyEmailCtx.portalUrl).toBeUndefined();
    expect(readyEmailCtx.paymentUrl).toBe(remoteReqs[0].hosted_url);
    expect(readyEmailCtx.paymentLinkPending).toBeUndefined();

    const readyCopyLink = await getInvoicePaymentLinkAction(invoiceId);
    expect(readyCopyLink).toEqual({ url: remoteReqs[0].hosted_url });

    // 6. Snapshot repair reconciles hosted_url using opaque externalReferenceResolver.
    await db('algapay_invoice_delegations')
      .where({ tenant, delegation_id: delegations[0].delegation_id })
      .update({ hosted_url: null, remote_request_id: null, state: 'pending' });

    const repair = await engine.repairFromSnapshot(tenant, connectionId);
    expect(repair.reconciledDelegations).toBe(1);
    const repairedDelegation = await db('algapay_invoice_delegations')
      .where({ tenant, delegation_id: delegations[0].delegation_id })
      .first();
    expect(repairedDelegation.hosted_url).toBe(remoteReqs[0].hosted_url);
    expect(repairedDelegation.remote_request_id).toBe(remoteReqs[0].request_id);
    expect(repairedDelegation.state).toBe('open');
  });

  it('T002 exclusions & 4-level precedence: excludes draft, void, paid, zero, credit-note, check, offline bank_transfer, and unsupported currency; respects MSP -> client -> profile -> invoice precedence and distinguishes online ach_debit', async () => {
    const tenant = await createTenant(db, `T002 Excl ${randomUUID().slice(0, 6)}`);
    await connectTenant(tenant, {
      merchant: { supported_currencies: ['USD'] },
      enabledCapabilities: { ach_debit: true, card: true, pdf_transfer: false },
    });

    // Excluded invoices
    const draftNotFinalized = await seedDraftInvoice(tenant, { totalAmount: 10000 });
    const zeroBalance = await seedDraftInvoice(tenant, { totalAmount: 0 });
    const negativeCreditNote = await seedDraftInvoice(tenant, { totalAmount: -5000, subtotal: -5000 });
    const checkInvoice = await seedDraftInvoice(tenant, { totalAmount: 10000, paymentMethod: 'check' });
    const bankTransferInvoice = await seedDraftInvoice(tenant, {
      totalAmount: 10000,
      paymentMethod: 'bank_transfer',
    });
    const unsupportedCurrency = await seedDraftInvoice(tenant, {
      totalAmount: 10000,
      currencyCode: 'GBP',
    });
    const fullyPaidDraft = await seedDraftInvoice(tenant, { totalAmount: 10000 });
    await db('invoice_payments').insert({
      tenant,
      payment_id: randomUUID(),
      invoice_id: fullyPaidDraft.invoiceId,
      amount: 10000,
      payment_date: host.clock.now(),
      payment_method: 'manual',
    });

    for (const inv of [
      zeroBalance,
      negativeCreditNote,
      checkInvoice,
      bankTransferInvoice,
      unsupportedCurrency,
      fullyPaidDraft,
    ]) {
      await finalizeInvoiceWithKnex(inv.invoiceId, db, tenant, null, { internalValidation: true });
    }

    // None of the excluded invoices (nor the unfinalized draft) produced delegations or outbox rows.
    const excludedIds = [
      draftNotFinalized.invoiceId,
      zeroBalance.invoiceId,
      negativeCreditNote.invoiceId,
      checkInvoice.invoiceId,
      bankTransferInvoice.invoiceId,
      unsupportedCurrency.invoiceId,
      fullyPaidDraft.invoiceId,
    ];
    expect(
      await db('algapay_invoice_delegations')
        .where({ tenant })
        .whereIn('invoice_id', excludedIds),
    ).toHaveLength(0);
    expect(await db('algapay_command_outbox').where({ tenant })).toHaveLength(0);

    // 4-level precedence: MSP disables -> client re-enables -> profile disables -> invoice re-enables.
    await db('default_billing_settings')
      .insert({
        tenant,
        algapay_preferences: JSON.stringify({ enabled: false }),
      })
      .onConflict('tenant')
      .merge({ algapay_preferences: JSON.stringify({ enabled: false }) });

    const clientId = await createClient(db, tenant, 'Precedence Client');
    // Client prefers offline bank_transfer at client level.
    await db('clients')
      .where({ tenant, client_id: clientId })
      .update({ preferred_payment_method: 'bank_transfer' });

    // Level 1 (MSP disabled) blocks invoice with no child override.
    const blockedByMsp = await seedDraftInvoice(tenant, { clientId, totalAmount: 12000 });
    await finalizeInvoiceWithKnex(blockedByMsp.invoiceId, db, tenant, null, { internalValidation: true });
    expect(
      await db('algapay_invoice_delegations').where({ tenant, invoice_id: blockedByMsp.invoiceId }),
    ).toHaveLength(0);

    // Level 2 (Client re-enables) still blocked by client's offline bank_transfer until overridden.
    await db('client_billing_settings')
      .insert({
        tenant,
        client_id: clientId,
        zero_dollar_invoice_handling: 'generate',
        suppress_zero_dollar_invoices: false,
        has_external_credit: false,
        algapay_preferences: JSON.stringify({ enabled: true, allowed_methods: ['ach_debit'] }),
      })
      .onConflict(['tenant', 'client_id'])
      .merge({
        algapay_preferences: JSON.stringify({ enabled: true, allowed_methods: ['ach_debit'] }),
      });

    const blockedByClientOffline = await seedDraftInvoice(tenant, { clientId, totalAmount: 12000 });
    await finalizeInvoiceWithKnex(blockedByClientOffline.invoiceId, db, tenant, null, {
      internalValidation: true,
    });
    expect(
      await db('algapay_invoice_delegations').where({
        tenant,
        invoice_id: blockedByClientOffline.invoiceId,
      }),
    ).toHaveLength(0);

    // Level 3 (Billing profile explicitly opts into online ach_debit, overriding client's offline bank_transfer,
    // while a separate disabled profile blocks delegation unless overridden at invoice level).
    const profileAchId = await seedBillingProfile(tenant, clientId, {
      name: 'Online ACH Profile',
      isDefault: true,
      preferredPaymentMethod: null,
      algapayPreferences: { enabled: true, allowed_methods: ['ach_debit'] },
    });
    const profileDisabledId = await seedBillingProfile(tenant, clientId, {
      name: 'Disabled Profile',
      isDefault: false,
      preferredPaymentMethod: 'credit_card',
      algapayPreferences: { enabled: false },
    });
    const blockedByProfile = await seedDraftInvoice(tenant, {
      clientId,
      billingProfileId: profileDisabledId,
      totalAmount: 12000,
    });
    await finalizeInvoiceWithKnex(blockedByProfile.invoiceId, db, tenant, null, {
      internalValidation: true,
    });
    expect(
      await db('algapay_invoice_delegations').where({
        tenant,
        invoice_id: blockedByProfile.invoiceId,
      }),
    ).toHaveLength(0);

    // Level 4 (Invoice re-enables AlgaPay while inheriting profile's online credit_card and client's allowed_methods ['ach_debit']).
    const enabledByInvoice = await seedDraftInvoice(tenant, {
      clientId,
      billingProfileId: profileDisabledId,
      totalAmount: 12000,
      algapayPreferences: { enabled: true },
    });
    await finalizeInvoiceWithKnex(enabledByInvoice.invoiceId, db, tenant, null, {
      internalValidation: true,
    });

    const createdDel = await db('algapay_invoice_delegations')
      .where({ tenant, invoice_id: enabledByInvoice.invoiceId })
      .first();
    expect(createdDel).toBeDefined();
    const createdCmd = await db('algapay_command_outbox')
      .where({ tenant, delegation_id: createdDel.delegation_id })
      .first();
    expect(createdCmd.payload.allowed_methods).toEqual(['ach_debit']);

    // Billing profile explicitly opting into online ach_debit overrides client's offline bank_transfer.
    const onlineAchInvoice = await seedDraftInvoice(tenant, {
      clientId,
      billingProfileId: profileAchId,
      totalAmount: 14500,
    });
    await finalizeInvoiceWithKnex(onlineAchInvoice.invoiceId, db, tenant, null, {
      internalValidation: true,
    });
    const achDel = await db('algapay_invoice_delegations')
      .where({ tenant, invoice_id: onlineAchInvoice.invoiceId })
      .first();
    expect(achDel).toBeDefined();
    const achCmd = await db('algapay_command_outbox')
      .where({ tenant, delegation_id: achDel.delegation_id })
      .first();
    expect(achCmd.payload.allowed_methods).toEqual(['ach_debit']);
  });

  it('T002 sharing consent: defaults omit contact/summary/pdf_transfer/line-items; separate opt-ins include contact, description, and capability-gated PDF transfer', async () => {
    const tenant = await createTenant(db, `T002 Consent ${randomUUID().slice(0, 6)}`);
    const { connectionId, remoteConnectionId } = await connectTenant(tenant, {
      merchant: { supported_currencies: ['USD'] },
      enabledCapabilities: { ach_debit: true, card: true, pdf_transfer: true },
    });

    const clientId = await createClient(db, tenant, 'Consent Corp');
    await db('clients')
      .where({ tenant, client_id: clientId })
      .update({ billing_email: 'ap@consent-corp.example' });
    const profileId = await seedBillingProfile(tenant, clientId, {
      billToName: 'Consent Corp AP',
      billingEmail: 'billing@consent-corp.example',
    });

    // 1. Default (all false) -> omits contact, summary, pdf_transfer
    const defaultInv = await seedDraftInvoice(tenant, {
      clientId,
      billingProfileId: profileId,
      totalAmount: 11000,
      prepaymentDescription: 'Sensitive description should not leak',
      poNumber: 'PO-SECRET',
    });
    await finalizeInvoiceWithKnex(defaultInv.invoiceId, db, tenant, null, { internalValidation: true });

    // 2. Contact only (share_contact: true, share_description: false, share_pdf: false)
    const contactOnlyInv = await seedDraftInvoice(tenant, {
      clientId,
      billingProfileId: profileId,
      totalAmount: 12000,
      prepaymentDescription: 'Still private description',
      algapayPreferences: { share_contact: true, share_description: false, share_pdf: false },
    });
    await finalizeInvoiceWithKnex(contactOnlyInv.invoiceId, db, tenant, null, { internalValidation: true });

    // 3. Description + PDF opted-in (share_contact: false, share_description: true, share_pdf: true)
    const descAndPdfInv = await seedDraftInvoice(tenant, {
      clientId,
      billingProfileId: profileId,
      totalAmount: 13000,
      prepaymentDescription: 'Quarterly managed services',
      poNumber: 'PO-2026-9',
      algapayPreferences: { share_contact: false, share_description: true, share_pdf: true },
    });
    await finalizeInvoiceWithKnex(descAndPdfInv.invoiceId, db, tenant, null, { internalValidation: true });

    const pdfBytes = Buffer.from('%PDF-1.4 synthetic invoice pdf');
    const pdfSha256 = createHash('sha256').update(pdfBytes).digest('hex');
    const resolvePdfTransfer = vi.fn(async ({ displayReference }: { displayReference: string }) => ({
      sha256: pdfSha256,
      content_type: 'application/pdf' as const,
      byte_length: pdfBytes.length,
      filename: `${displayReference}.pdf`,
      content_base64: pdfBytes.toString('base64'),
    }));

    const engine = makeEngine({ resolvePdfTransfer });
    const summary = await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });
    expect(summary).toMatchObject({ claimed: 3, succeeded: 3, parked: 0 });
    // PDF resolver called ONLY for the 1 invoice that opted into share_pdf!
    expect(resolvePdfTransfer).toHaveBeenCalledTimes(1);

    const remoteReqs = (
      await stateView<Array<PaymentRequest & { connection_id: string }>>('payment-requests')
    ).filter((r) => r.connection_id === remoteConnectionId);
    const byExtRef = new Map(remoteReqs.map((r) => [r.external_reference, r]));

    const defaultReq = byExtRef.get(deriveAlgaPayInvoiceExternalRef(CONFIG, tenant, defaultInv.invoiceId))!;
    expect(defaultReq.contact).toBeNull();
    expect(defaultReq.summary).toBeNull();
    expect(defaultReq.pdf_transfer).toBeNull();
    expect(defaultReq).not.toHaveProperty('line_items');

    const contactReq = byExtRef.get(deriveAlgaPayInvoiceExternalRef(CONFIG, tenant, contactOnlyInv.invoiceId))!;
    expect(contactReq.contact).toEqual({
      name: 'Consent Corp AP',
      email: 'billing@consent-corp.example',
    });
    expect(contactReq.summary).toBeNull();
    expect(contactReq.pdf_transfer).toBeNull();

    const descPdfReq = byExtRef.get(deriveAlgaPayInvoiceExternalRef(CONFIG, tenant, descAndPdfInv.invoiceId))!;
    expect(descPdfReq.contact).toBeNull();
    expect(descPdfReq.summary).toEqual({
      title: `Invoice ${descAndPdfInv.invoiceNumber}`,
      description: 'Quarterly managed services',
      memo: 'PO PO-2026-9',
    });
    expect(descPdfReq.pdf_transfer).toEqual({
      sha256: pdfSha256,
      content_type: 'application/pdf',
      byte_length: pdfBytes.length,
      filename: `${descAndPdfInv.invoiceNumber}.pdf`,
    });

    // Customer record exists under the opaque customer reference
    const customers = (
      await stateView<Array<Customer & { connection_id: string }>>('customers')
    ).filter((c) => c.connection_id === remoteConnectionId);
    expect(customers).toHaveLength(1);
    expect(customers[0].external_reference).toBe(
      deriveAlgaPayCustomerRef(CONFIG, tenant, { clientId, billingProfileId: profileId }),
    );
  });

  it('S12 settles zero cash only when the existing flag and full publication eligibility allow it', async () => {
    const tenant = await createTenant(db, 's12 finalization boundary');
    await connectTenant(tenant, { enabledCapabilities: { card: true } });
    for (const [flagEnabled, paymentMethod, expectedStatus] of [
      [false, null, 'sent'],
      [true, 'check', 'sent'],
      [true, null, 'paid'],
    ] as const) {
      featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, flagEnabled);
      const { invoiceId } = await seedDraftInvoice(tenant, { totalAmount: 15_000, paymentMethod });
      await db('invoices').where({ tenant, invoice_id: invoiceId }).update({ credit_applied: 15_000 });
      await finalizeInvoiceWithKnex(invoiceId, db, tenant, null, {
        internalValidation: true, skipAutoApply: true,
      });
      expect(await db('invoices').where({ tenant, invoice_id: invoiceId }).first())
        .toMatchObject({ status: expectedStatus });
      expect(await db('invoice_payments').where({ tenant, invoice_id: invoiceId })).toHaveLength(0);
      expect(await db('algapay_invoice_delegations').where({ tenant, invoice_id: invoiceId })).toHaveLength(0);
    }
  });

  it('T002 feature flag off: creates zero delegations/outbox rows and keeps link contexts on pre-S7 behavior', async () => {
    const tenant = await createTenant(db, `T002 FlagOff ${randomUUID().slice(0, 6)}`);
    authContext.tenant = tenant;
    await connectTenant(tenant, {
      merchant: { supported_currencies: ['USD'] },
      enabledCapabilities: { ach_debit: true, card: true },
    });

    featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);

    const { invoiceId } = await seedDraftInvoice(tenant, { totalAmount: 19900 });
    await finalizeInvoiceWithKnex(invoiceId, db, tenant, null, { internalValidation: true });

    const finalized = await db('invoices').where({ tenant, invoice_id: invoiceId }).first();
    expect(finalized.status).toBe('sent');
    expect(
      await db('algapay_invoice_delegations').where({ tenant, invoice_id: invoiceId }),
    ).toHaveLength(0);
    expect(await db('algapay_command_outbox').where({ tenant })).toHaveLength(0);

    const emailCtx = await getInvoiceEmailLinkContext(tenant, finalized, { knex: db });
    expect(emailCtx.paymentUrl).toBeUndefined();
    expect(emailCtx.paymentLinkPending).toBeUndefined();

    const copyLink = await getInvoicePaymentLinkAction(invoiceId);
    expect(copyLink).toMatchObject({ reason: 'online-payments-off' });
  });

  it('T002 direct-pinned exclusion & migration down/up idempotency: excludes invoices pinned to direct Stripe and proves CE migration runs cleanly down and up', async () => {
    const tenant = await createTenant(db, `T002 DirectPin ${randomUUID().slice(0, 6)}`);
    await connectTenant(tenant, {
      merchant: { supported_currencies: ['USD'] },
      enabledCapabilities: { ach_debit: true, card: true },
    });

    const providerMigration = await import('../../../../ee/server/migrations/20251124120000_create_payment_provider_tables.cjs');
    const recoveryMigration = await import('../../../../ee/server/migrations/20261222150000_track_legacy_checkout_credit_recovery.cjs');
    await providerMigration.up(db);
    await recoveryMigration.up(db);
    try {
      for (const status of ['active', 'expire_pending']) {
        const { invoiceId } = await seedDraftInvoice(tenant, { totalAmount: 15_000 });
        await db('invoice_payment_links').insert({
          tenant, invoice_id: invoiceId, provider_type: 'stripe', external_link_id: `cs_${randomUUID()}`,
          url: 'https://checkout.stripe.com/t002', amount: 15_000, currency: 'USD', status,
        });

        await finalizeInvoiceWithKnex(invoiceId, db, tenant, null, { internalValidation: true });

        expect(await db('algapay_invoice_delegations').where({ tenant, invoice_id: invoiceId })).toHaveLength(0);
        expect(await db('algapay_command_outbox').where({ tenant })).toHaveLength(0);
      }
    } finally {
      await providerMigration.down(db);
    }

    // Prove the additive CE migration runs cleanly down and up (including retry-safe repeated up).
    const migration = await import(
      '../../../migrations/20261214010000_add_algapay_publish_preferences_and_hosted_url.cjs'
    );
    await migration.down(db);
    expect(await db.schema.hasColumn('algapay_invoice_delegations', 'hosted_url')).toBe(false);
    expect(await db.schema.hasColumn('default_billing_settings', 'algapay_preferences')).toBe(false);
    expect(await db.schema.hasColumn('client_billing_settings', 'algapay_preferences')).toBe(false);
    expect(await db.schema.hasColumn('client_billing_profiles', 'algapay_preferences')).toBe(false);
    expect(await db.schema.hasColumn('invoices', 'algapay_preferences')).toBe(false);

    await migration.up(db);
    await migration.up(db); // idempotent re-run
    expect(await db.schema.hasColumn('algapay_invoice_delegations', 'hosted_url')).toBe(true);
    expect(await db.schema.hasColumn('default_billing_settings', 'algapay_preferences')).toBe(true);
    expect(await db.schema.hasColumn('client_billing_settings', 'algapay_preferences')).toBe(true);
    expect(await db.schema.hasColumn('client_billing_profiles', 'algapay_preferences')).toBe(true);
    expect(await db.schema.hasColumn('invoices', 'algapay_preferences')).toBe(true);
  });

  describe('direct autopay around credit recovery', () => {
    beforeEach(async () => {
      const providerMigration = await import('../../../../ee/server/migrations/20251124120000_create_payment_provider_tables.cjs');
      const autopayMigration = await import('../../../../ee/server/migrations/20260926091000_create_autopay_tables.cjs');
      const recoveryMigration = await import('../../../../ee/server/migrations/20261222150000_track_legacy_checkout_credit_recovery.cjs');
      await providerMigration.up(db);
      await recoveryMigration.up(db);
      await autopayMigration.up(db);
      // Attempt rows carry the bank-debit columns on every migrated database.
      await (await import('../../../../ee/server/migrations/20261228031312_stripe_ach_autopay.cjs')).up(db);
      await (await import('../../../../ee/server/migrations/20261228035400_recover_stripe_ach_work.cjs')).up(db);
      const submissionMigration = await import('../../../../ee/server/migrations/20270101044055_mark_unsubmitted_recovered_autopay.cjs');
      await submissionMigration.up(db);
      const reservationMigration = await import('../../../../ee/server/migrations/20270101044057_reserve_recovered_autopay_submission.cjs');
      await reservationMigration.up(db);
      directPayment.charge.mockReset();
      directPayment.createLink.mockReset().mockResolvedValue({
        paymentLinkId: 'cs_legacy_new', externalLinkId: 'cs_legacy_new', url: 'https://checkout.stripe.com/legacy',
        provider: 'stripe',
      });
      directPayment.reserveLink.mockReset();
      directPayment.prepareCharge.mockReset();
      directPayment.retrieveIntent.mockReset();
      directPayment.autopayScope.mockReset();
      directPayment.observeReservedIntent.mockReset();
      directPayment.expireLink.mockReset().mockResolvedValue(undefined);
      directPayment.linkStatus.mockReset().mockResolvedValue(null);
      directPayment.verifiedUnused.mockReset().mockResolvedValue(null);
    });

    afterEach(async () => {
      vi.useRealTimers();
      vi.unstubAllEnvs();
      const autopayMigration = await import('../../../../ee/server/migrations/20260926091000_create_autopay_tables.cjs');
      const providerMigration = await import('../../../../ee/server/migrations/20251124120000_create_payment_provider_tables.cjs');
      await autopayMigration.down(db);
      await providerMigration.down(db);
    });

    async function seedDirectEnrollment(tenant: string, clientId: string, profileId: string) {
      const { AutopayService } = await import('../../../../ee/server/src/lib/payments/AutopayService');
      await db('payment_provider_configs').insert({
        tenant, provider_type: 'stripe', is_enabled: true, settings: { autopayEnabled: true },
      });
      async function createCard() {
        const paymentMethodId = randomUUID();
        await db('payment_methods').insert({
          tenant, client_id: clientId, billing_profile_id: profileId,
          payment_method_id: paymentMethodId, type: 'credit_card', last4: '4242',
          provider_type: 'stripe', status: 'active',
          external_customer_id: 'cus_t022', external_payment_method_id: `pm_${paymentMethodId}`,
        });
        return paymentMethodId;
      }
      const autopay = await AutopayService.create(tenant);
      const enroll = (id: string) => autopay.enroll(profileId, id, {
        userId: null, source: 'client_portal', consentTextVersion: '1',
      });
      const paymentMethodId = await createCard();
      await enroll(paymentMethodId);
      return { autopay, paymentMethodId, createCard, enroll };
    }

    it('keeps ordinary flag-off legacy Stripe status reads free of recovery state', async () => {
      const { PaymentService } = await import('../../../../ee/server/src/lib/payments/PaymentService');
      vi.stubEnv('EDITION', 'enterprise');
      vi.stubEnv('NEXT_PUBLIC_EDITION', 'enterprise');
      featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
      const tenant = await createTenant(db, 'Ordinary legacy Stripe status');
      const { invoiceId } = await seedCreditInvoice(tenant);
      await db('payment_provider_configs').insert({ tenant, provider_type: 'stripe', is_enabled: true });
      const { externalLinkId, link } = await seedCheckout(tenant, invoiceId, 'cancelled');
      await link().update({ metadata: { replaced: true } });
      const open = openCheckout(tenant, invoiceId, externalLinkId, 45_000, 'https://checkout.stripe.com/ordinary');
      directPayment.linkStatus.mockResolvedValue({
        ...open, paymentId: 'pi_ordinary_legacy', status: 'processing',
        checkout: { ...open.checkout!, status: 'complete', intentStatus: 'processing' },
      });

      const status = await (await PaymentService.create(tenant)).getInvoicePaymentStatus(invoiceId);
      expect(status).toMatchObject({ paymentId: 'pi_ordinary_legacy', status: 'processing' });
      expect(status).not.toHaveProperty('checkout');
      expect(await link()).toMatchObject({ status: 'cancelled', credit_recovery_checkout: null });
      expect(await db('payment_webhook_events').where({ tenant, invoice_id: invoiceId })).toHaveLength(0);
    });

    it.each(['pending', 'awaiting_checkout_outcome'])(
      'retires an ordinary flag-off Stripe session after closure (prior state %s)',
      async (expireState) => {
        const { PaymentService } = await import('../../../../ee/server/src/lib/payments/PaymentService');
        vi.stubEnv('EDITION', 'enterprise');
        vi.stubEnv('NEXT_PUBLIC_EDITION', 'enterprise');
        featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
        const tenant = await createTenant(db, 'Ordinary Stripe expiration retry');
        const { invoiceId } = await seedCreditInvoice(tenant);
        await db('payment_provider_configs').insert({ tenant, provider_type: 'stripe', is_enabled: true });
        const { externalLinkId, link } = await seedCheckout(tenant, invoiceId, 'expire_pending');
        const intentId = 'pi_ordinary_expiration';
        await link().update({ metadata: {
          expire_state: expireState,
          ...(expireState === 'awaiting_checkout_outcome' ? { payment_intent: intentId } : {}),
        } });
        directPayment.expireLink.mockRejectedValue(new Error('Session already expired'));
        const payment = {
          paymentId: intentId, status: 'cancelled' as const, amount: 45_000, currency: 'USD', createdAt: new Date(),
          checkout: {
            sessionId: externalLinkId, status: 'expired' as const, paymentStatus: 'unpaid' as const,
            intentStatus: 'canceled', metadata: {},
          },
        };
        directPayment.linkStatus
          .mockResolvedValueOnce({ ...payment, checkout: { ...payment.checkout, sessionId: 'cs_other' } })
          .mockResolvedValueOnce({ ...payment, checkout: { ...payment.checkout, status: 'open' } })
          .mockResolvedValue(payment);
        const service = await PaymentService.create(tenant);

        if (expireState === 'pending') {
          // As on main, a failed expiry of an ordinary link follows the plain session status.
          await service.expireActiveLinksForInvoice(invoiceId);
          await service.expireActiveLinksForInvoice(invoiceId);
          expect(await link()).toMatchObject({ status: 'expired' });
          expect(directPayment.linkStatus.mock.calls).toEqual([[externalLinkId]]);
          expect(directPayment.expireLink).toHaveBeenCalledTimes(1);
          return;
        }
        for (let attempt = 0; attempt < 2; attempt++) {
          await service.expireActiveLinksForInvoice(invoiceId);
          expect(await link()).toMatchObject({ status: 'expire_pending', metadata: { expire_state: expireState } });
        }
        await service.expireActiveLinksForInvoice(invoiceId);
        await service.expireActiveLinksForInvoice(invoiceId);
        expect(await link()).toMatchObject({ status: 'expired' });
        expect(directPayment.linkStatus.mock.calls).toEqual(Array.from({ length: 3 }, () => [externalLinkId]));
        expect(directPayment.expireLink).not.toHaveBeenCalled();
      },
    );

    async function seedHeldDirectInvoice() {
      const tenant = await createTenant(db, 'T022 direct handoff');
      const { connectionId, remoteConnectionId } = await connectTenant(tenant, {
        enabledCapabilities: { card: true, autopay: true },
      });
      const { invoiceId, clientId, profileId, creditId } = await seedCreditInvoice(tenant, { profile: true });
      await seedAutopayAuthorization(tenant, connectionId, clientId, profileId!);
      await db.transaction((trx) => finalizeInvoiceWithKnex(invoiceId, trx, tenant, null));
      const invoice = db('invoices').where({ tenant, invoice_id: invoiceId });
      const enrollment = await seedDirectEnrollment(tenant, clientId, profileId!);
      // The recovery fixture represents a mandate already in effect at finalization.
      await db('billing_profile_autopay').where({ tenant, billing_profile_id: profileId })
        .update({ authorized_at: db.raw("now() - interval '1 day'") });
      return { tenant, connectionId, remoteConnectionId, invoiceId, invoice, profileId, creditId, ...enrollment };
    }

    it.each([
      { flagEnabled: true, scenario: 'unchanged' },
      { flagEnabled: false, scenario: 'unchanged' },
      { flagEnabled: true, scenario: 'decline' },
      { flagEnabled: false, scenario: 'decline' },
      { flagEnabled: true, scenario: 'decline then different card' },
      { flagEnabled: false, scenario: 'decline then same card' },
      { flagEnabled: false, scenario: 'decline then revoked' },
      { flagEnabled: true, scenario: 'different card' },
      { flagEnabled: true, scenario: 'same card' },
      { flagEnabled: false, scenario: 'same card' },
      { flagEnabled: true, scenario: 'revoked' },
      { flagEnabled: true, scenario: 'no enrollment at recovery' },
      { flagEnabled: true, scenario: 'same card before recovery' },
      { flagEnabled: true, scenario: 'processing' },
      { flagEnabled: true, scenario: 'lost response' },
      { flagEnabled: false, scenario: 'lost response' },
    ])('T022 preserves the held invoice on a lookup failure and resumes its attempt ($scenario, flag $flagEnabled)', async ({ flagEnabled, scenario }) => {
      const { tenant, connectionId, remoteConnectionId, invoiceId, invoice, profileId, creditId,
        autopay, paymentMethodId, createCard, enroll } = await seedHeldDirectInvoice();
      const attempts = () => db('invoice_autopay_attempts').where({ tenant, invoice_id: invoiceId });
      const engine = makeEngine();
      setEnv('NEXTAUTH_SECRET', 't022-test-token-secret');
      const { token } = issuePaymentLinkToken({ tenantId: tenant, invoiceId, lifetimeHours: 24 });
      const getCheckoutUrl = vi.fn(async () => 'https://checkout.stripe.com/t022');
      let attemptId = randomUUID();
      const originalAttempt = () => attempts().where({ attempt_id: attemptId }).first();
      const declining = scenario.startsWith('decline');
      const grossInvoice = await invoice.clone().first();
      expect(Number(grossInvoice.total_amount)).toBe(50_000);
      expect(grossInvoice.credit_applied).toBe(0);

      featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, flagEnabled);
      ownershipFault.enabled = true;
      try {
        expect.soft(await resolvePayLink(token, {
          now: () => new Date(), loadInvoice: () => invoice.clone().first(),
          buildPortalUrl: async () => null, getCheckoutUrl,
        })).toMatchObject({ kind: 'fallback' });
        expect.soft(getCheckoutUrl).not.toHaveBeenCalled();
        await expect.soft(autopay.prepareInvoiceAutopay(invoiceId)).rejects.toThrow(/collection ownership/);
        expect.soft(await attempts()).toHaveLength(0);
        await attempts().delete(); // Keep the existing-attempt check independent of the preparation regression.
        await db('invoice_autopay_attempts').insert({
          tenant, attempt_id: attemptId, invoice_id: invoiceId, billing_profile_id: profileId,
          payment_method_id: paymentMethodId, attempt_number: 1, scheduled_for: new Date(), status: 'scheduled',
          amount: 50_000, currency: 'USD', provider_type: 'stripe', idempotency_key: attemptId,
        });
        expect.soft(await autopay.listAutopayReconcileWork()).toEqual([]);
        await expect.soft(autopay.executeAttempt(attemptId)).rejects.toThrow(/collection ownership/);
        expect.soft(await originalAttempt()).toMatchObject({ status: 'scheduled', amount: 50_000 });
        expect.soft(directPayment.charge).not.toHaveBeenCalled();
        expect(await engine.dispatchOutbox(tenant, connectionId)).toMatchObject({ claimed: 0 });
        await engine.pollEvents(tenant, connectionId);
        expect(await readRequests(remoteConnectionId)).toHaveLength(0);
        expect(await db('algapay_attempt_reservations').where({ tenant })).toHaveLength(0);
        await expect(control('algapay/actions/request-confirmation', {
          connectionId: remoteConnectionId, requestId: 'unpublished_t022',
        })).rejects.toThrow(/not found/i);
        expect(await db('algapay_command_outbox').where({ tenant }).where('operation', 'like', 'confirmation.%'))
          .toHaveLength(0);
        const held = await db('algapay_command_outbox').where({ tenant }).first();
        expect(held).toMatchObject({ status: 'held_for_credit', attempt_count: 0 });
        expect(held.payload).not.toHaveProperty('amount');
        expect(Number((await db('credit_tracking').where({ tenant, credit_id: creditId }).first()).remaining_amount)).toBe(5_000);
      } finally {
        ownershipFault.enabled = false;
      }

      const enrollment = () => db('billing_profile_autopay').where({ tenant, billing_profile_id: profileId });
      const originalAuthorization = await enrollment().first(db.raw('extract(epoch from authorized_at)::text as epoch'));
      const revokeAndMaybeEnroll = async () => {
        await autopay.disenroll(profileId!, 'test_revoked', null);
        if (scenario.startsWith('revoked')) return;
        await enroll(scenario === 'different card' || scenario === 'processing' ? await createCard() : paymentMethodId);
        expect((await enrollment().first(db.raw('extract(epoch from authorized_at)::text as epoch'))).epoch)
          .not.toBe(originalAuthorization.epoch);
      };
      if (scenario === 'unchanged') {
        ownershipFault.enrollment = true;
        try {
          await engine.runTenantSync(tenant);
        } finally {
          ownershipFault.enrollment = false;
        }
        const held = await db('algapay_command_outbox').where({ tenant }).first();
        expect(held).toMatchObject({
          status: 'held_for_credit', attempt_count: 0, last_error_code: 'automatic_credit_resolution_failed',
        });
        expect(held.payload).not.toHaveProperty('amount');
        expect(await attempts().first()).toMatchObject({ status: 'scheduled' });
        expect(await db('credit_allocations').where({ tenant, invoice_id: invoiceId })).toHaveLength(0);
        expect(await db('invoice_payments').where({ tenant, invoice_id: invoiceId })).toHaveLength(0);
        expect(directPayment.charge).not.toHaveBeenCalled();
        expect(await readRequests(remoteConnectionId)).toHaveLength(0);
        host.clock.advance(60_001);
      }
      const finalizedAt = new Date(grossInvoice.finalized_at);
      const dueAt = new Date(finalizedAt.getTime() + 14 * 86_400_000);
      if (declining) {
        await invoice.clone().update({ due_date: dueAt });
        await db('payment_provider_configs').where({ tenant, provider_type: 'stripe' }).update({
          settings: { autopayEnabled: true, autopayChargeTiming: 'on_due_date' },
        });
        // The lookup-failure probe used a synthetic row. Schedule the real attempt
        // through the production entry point as soon as finalization's hold clears.
        await attempts().where({ attempt_id: attemptId }).delete();
      }
      const changedBeforeRecovery = scenario === 'same card before recovery';
      const missingAtRecovery = scenario === 'no enrollment at recovery';
      if (changedBeforeRecovery) await revokeAndMaybeEnroll();
      if (missingAtRecovery) await autopay.disenroll(profileId!, 'test_revoked', null);
      await engine.runTenantSync(tenant);
      if (declining) {
        const scheduled = await autopay.prepareInvoiceAutopay(invoiceId);
        if (!('attemptId' in scheduled)) throw new Error(scheduled.reason);
        attemptId = scheduled.attemptId;
        expect(scheduled.scheduledFor).toBe(dueAt.toISOString());
        expect(await originalAttempt()).toMatchObject({ amount: 45_000, attempt_number: 1, status: 'scheduled' });
      }
      expect.soft(await autopay.listAutopayReconcileWork()).toEqual([{ invoiceId, hasOpenAttempt: true }]);
      expect(await db('algapay_command_outbox').where({ tenant }).first()).toMatchObject({
        status: 'cancelled', attempt_count: 0, last_error_code: 'direct_collection_before_publish',
      });
      const release = await db('algapay_invoice_delegations').where({ tenant, invoice_id: invoiceId }).first();
      expect(release.coordination_state).toMatchObject({ initial_credit_released_to_direct: true });
      if (missingAtRecovery) {
        expect(release.coordination_state).not.toHaveProperty('initial_credit_direct_enrollment');
      } else {
        const currentAuthorization = await enrollment().first(db.raw('extract(epoch from authorized_at)::text as epoch'));
        expect(release.coordination_state.initial_credit_direct_enrollment).toEqual({
          billing_profile_id: profileId, payment_method_id: paymentMethodId, authorized_at_epoch: currentAuthorization.epoch,
        });
      }
      const lostResponse = scenario === 'lost response';
      const collects = scenario === 'unchanged' || scenario === 'processing' || lostResponse;
      if (scenario === 'processing' || lostResponse) {
        if (lostResponse) directPayment.charge.mockRejectedValueOnce(new Error('Synthetic lost charge response'));
        else directPayment.charge.mockResolvedValueOnce({ status: 'processing', paymentIntentId: 'pi_t022_synthetic' });
        expect(await autopay.executeAttempt(attemptId)).toMatchObject({ status: 'processing' });
        await invoice.clone().update({ total_amount: 60_000 });
        expect(await autopay.executeAttempt(attemptId)).toMatchObject({ status: 'processing' });
        await revokeAndMaybeEnroll();
        expect(await autopay.executeAttempt(attemptId)).toMatchObject({ status: 'processing' });
        const submitted = {
          amount: 45_000, payment_method_id: paymentMethodId, idempotency_key: attemptId,
        };
        expect(await originalAttempt()).toMatchObject({
          ...submitted, status: 'processing', payment_intent_id: lostResponse ? null : 'pi_t022_synthetic',
        });
        directPayment.retrieveIntent.mockResolvedValueOnce(null);
        expect(await autopay.reconcileAttempt(attemptId, !lostResponse)).toMatchObject({ status: 'unresolved' });
        directPayment.retrieveIntent.mockResolvedValueOnce(
          autopayIntentEvidence(tenant, directPayment.charge.mock.calls[0][0], 'pi_t022_synthetic'),
        );
        expect(await autopay.reconcileAttempt(attemptId)).toEqual({ status: 'succeeded' });
        expect(directPayment.retrieveIntent.mock.calls.every(([id]) => id === attemptId)).toBe(true);
        expect(await originalAttempt()).toMatchObject({
          ...submitted, status: 'succeeded', payment_intent_id: 'pi_t022_synthetic',
        });
      } else if (declining) {
        const initialIdempotencyKey = `autopay:${tenant}:${invoiceId}:${attemptId}`;
        vi.setSystemTime(dueAt);
        directPayment.charge.mockImplementationOnce(async () => {
          expect.soft(await originalAttempt()).toMatchObject({
            status: 'processing', amount: 45_000, payment_method_id: paymentMethodId,
          });
          return {
            status: 'failed', paymentIntentId: 'pi_t022_declined',
            failureCode: 'card_declined', declineCode: 'insufficient_funds',
            message: 'Synthetic retryable decline',
          };
        });
        const outcome = await autopay.executeAttempt(attemptId);
        expect(outcome).toMatchObject({ status: 'failed', retryAt: expect.any(String), hard: false });
        expect(directPayment.charge).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          amount: 45_000, attemptId, idempotencyKey: initialIdempotencyKey, paymentMethodId: `pm_${paymentMethodId}`,
        }));
        expect.soft(await originalAttempt()).toMatchObject({
          amount: 45_000, status: 'failed', payment_method_id: paymentMethodId, payment_intent_id: 'pi_t022_declined',
          failure_code: 'card_declined', decline_code: 'insufficient_funds', idempotency_key: initialIdempotencyKey,
        });
        const failureEvents = vi.mocked(publishWorkflowEvent).mock.calls.map(([event]) => event)
          .filter((event) => event.eventType === 'PAYMENT_FAILED' && event.ctx.tenantId === tenant);
        expect.soft(failureEvents).toEqual([expect.objectContaining({
          idempotencyKey: `autopay_failed:${attemptId}`,
          payload: expect.objectContaining({ invoiceId, amount: '45000', currency: 'USD', retryable: true }),
        })]);
        if (!outcome.retryAt) throw new Error('Expected a retry after the synthetic decline');
        const retry = await autopay.createRetryAttempt(attemptId, outcome.retryAt);
        expect(retry.attemptId).not.toBe(attemptId);
        expect.soft(await attempts().where({ attempt_id: retry.attemptId }).first()).toMatchObject({
          amount: 45_000, status: 'scheduled', attempt_number: 2, payment_method_id: paymentMethodId,
          payment_intent_id: null, idempotency_key: `autopay:${tenant}:${invoiceId}:${retry.attemptId}`,
        });
        await attempts().where({ attempt_id: retry.attemptId }).update({ created_at: dueAt });
        const consentUnchanged = scenario === 'decline';
        if (!consentUnchanged) {
          await autopay.disenroll(profileId!, 'test_revoked', null);
          if (scenario.endsWith('different card')) await enroll(await createCard());
          if (scenario.endsWith('same card')) {
            await enroll(paymentMethodId);
            // Preserve all other eligibility while changing consent at sub-millisecond precision.
            await enrollment().update({
              authorized_at: db.raw("to_timestamp(?::numeric) + interval '1 microsecond'", [originalAuthorization.epoch]),
            });
            const updated = await enrollment().first(db.raw(
              'extract(epoch from authorized_at) - ?::numeric as difference', [originalAuthorization.epoch],
            ));
            expect(Number(updated.difference)).toBe(0.000001);
          }
        }
        vi.setSystemTime(new Date(retry.scheduledFor));
        const expected = consentUnchanged
          ? { status: 'succeeded' }
          : { status: 'cancelled', reason: 'no_chargeable_method' };
        expect.soft(await autopay.executeAttempt(retry.attemptId)).toEqual(expected);
        expect(await autopay.executeAttempt(retry.attemptId)).toMatchObject({ status: expected.status });
        vi.useRealTimers();
        await engine.runTenantSync(tenant);
        expect.soft(directPayment.charge).toHaveBeenCalledTimes(consentUnchanged ? 2 : 1);
        if (consentUnchanged) {
          expect.soft(directPayment.charge).toHaveBeenLastCalledWith(expect.objectContaining({
            attemptId: retry.attemptId, amount: 45_000,
            idempotencyKey: `autopay:${tenant}:${invoiceId}:${retry.attemptId}`,
          }));
        }
        await expectCheckoutLedger(tenant, invoiceId, consentUnchanged ? [45_000] : []);
        expect(await readRequests(remoteConnectionId)).toHaveLength(0);
        expect(await db('algapay_attempt_reservations').where({ tenant })).toHaveLength(0);
        return;
      } else if (collects) {
        const results = await Promise.all([autopay.executeAttempt(attemptId), autopay.executeAttempt(attemptId)]);
        expect(results).toContainEqual({ status: 'succeeded' });
        expect(results.every(({ status }) => status === 'succeeded' || status === 'processing')).toBe(true);
      } else {
        if (missingAtRecovery) await enroll(paymentMethodId);
        else if (!changedBeforeRecovery) await revokeAndMaybeEnroll();
        expect.soft(await autopay.evaluateEnrollmentForInvoice(attemptId)).toEqual({ status: 'none' });
        expect.soft(await autopay.executeAttempt(attemptId)).toEqual({ status: 'cancelled', reason: 'no_chargeable_method' });
      }
      await engine.runTenantSync(tenant);
      const status = collects ? 'succeeded' : 'cancelled';
      expect.soft(await autopay.executeAttempt(attemptId)).toMatchObject({ status });
      expect.soft(await attempts()).toMatchObject([{ status, payment_method_id: paymentMethodId }]);
      if (collects) {
        expect(await autopay.listAutopayReconcileWork()).toEqual([]);
        expect(directPayment.charge).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          attemptId, amount: 45_000, paymentMethodId: `pm_${paymentMethodId}`,
        }));
      } else {
        expect.soft(directPayment.charge).not.toHaveBeenCalled();
      }
      expect((await db('credit_allocations').where({ tenant, invoice_id: invoiceId })).map((row) => Number(row.amount))).toEqual([5_000]);
      expect.soft((await db('invoice_payments').where({ tenant, invoice_id: invoiceId })).map((row) => Number(row.amount)))
        .toEqual(collects ? [45_000] : []);
      expect(await readRequests(remoteConnectionId)).toHaveLength(0);
      expect(await db('algapay_attempt_reservations').where({ tenant })).toHaveLength(0);
    });

    async function seedCheckout(tenant: string, invoiceId: string, status = 'active') {
      const externalLinkId = `cs_${randomUUID()}`;
      await db('invoice_payment_links').insert({
        tenant, invoice_id: invoiceId, provider_type: 'stripe', external_link_id: externalLinkId,
        url: 'https://checkout.stripe.com/t022', amount: 45_000, currency: 'USD', status,
      });
      return { externalLinkId, link: () => db('invoice_payment_links').where({ tenant, external_link_id: externalLinkId }).first() };
    }

    function reportPaidCheckout(
      tenant: string, invoiceId: string, externalLinkId: string, paymentIntentId: string, amount = 45_000,
    ) {
      directPayment.expireLink.mockRejectedValue(new Error('Stripe Checkout is complete'));
      directPayment.linkStatus.mockResolvedValue({
        paymentId: paymentIntentId, status: 'succeeded', amount, currency: 'USD', createdAt: new Date(),
        checkout: {
          sessionId: externalLinkId, status: 'complete', paymentStatus: 'paid', intentStatus: 'succeeded',
          metadata: { tenant_id: tenant, invoice_id: invoiceId },
        },
      });
    }

    async function postCheckout(tenant: string, invoiceId: string, externalLinkId: string, paymentIntentId: string, amount = 45_000) {
      const { PaymentService } = await import('../../../../ee/server/src/lib/payments/PaymentService');
      const service = await PaymentService.create(tenant);
      const event = {
        eventId: `evt_${paymentIntentId}`, eventType: 'checkout.session.completed', provider: 'stripe' as const,
        payload: {}, invoiceId, externalLinkId, paymentIntentId, amount, currency: 'USD', status: 'succeeded' as const,
      };
      expect(await service.processWebhookEvent(event)).toMatchObject({ success: true, paymentRecorded: true });
      expect(await service.processWebhookEvent(event)).toMatchObject({ success: true, paymentRecorded: false });
    }

    async function recoveredCheckoutFixture() {
      const { PaymentService } = await import('../../../../ee/server/src/lib/payments/PaymentService');
      const fixture = await seedHeldDirectInvoice();
      await makeEngine().runTenantSync(fixture.tenant);
      const { tenant, invoiceId, autopay } = fixture;
      await db('clients').where({ tenant, client_id: (await fixture.invoice.clone().first()).client_id })
        .update({ billing_email: 'checkout@example.test' });
      const prepared = await autopay.prepareInvoiceAutopay(invoiceId);
      if (!('attemptId' in prepared)) throw new Error(prepared.reason);
      return { ...fixture, service: await PaymentService.create(tenant), attemptId: prepared.attemptId };
    }

    function openCheckout(tenant: string, invoiceId: string, sessionId: string, amount: number, url: string): PaymentDetails {
      return {
        status: 'pending', paymentId: sessionId, amount, currency: 'USD', createdAt: new Date(),
        checkout: {
          sessionId, url, status: 'open', paymentStatus: 'unpaid',
          metadata: { tenant_id: tenant, invoice_id: invoiceId },
        },
      };
    }

    it.each([
      { scenario: 'ordinary flag-off', protectedInvoice: false, enabled: false },
      { scenario: 'protected', protectedInvoice: true, enabled: true },
      { scenario: 'protected after rollback', protectedInvoice: true, enabled: false },
    ])('T022 reports an open Checkout with a canceled intent ($scenario)', async ({ protectedInvoice, enabled }) => {
      const { PaymentService } = await import('../../../../ee/server/src/lib/payments/PaymentService');
      const { StripePaymentProvider } = await import('../../../../ee/server/src/lib/payments/StripePaymentProvider');
      const fixture = protectedInvoice ? await recoveredCheckoutFixture() : await (async () => {
        const tenant = await createTenant(db, 'Ordinary flag-off Checkout status');
        const { invoiceId } = await seedCreditInvoice(tenant);
        await db('payment_provider_configs').insert({ tenant, provider_type: 'stripe', is_enabled: true });
        return { tenant, invoiceId, service: await PaymentService.create(tenant) };
      })();
      const { tenant, invoiceId, service } = fixture;
      featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, enabled);
      const { externalLinkId, link } = await seedCheckout(tenant, invoiceId);
      const { link_id: linkId, url } = await link();
      await link().update({ expires_at: new Date(Date.now() + 3_600_000) });
      const metadata = { tenant_id: tenant, invoice_id: invoiceId, payment_link_id: linkId };
      const session = {
        id: externalLinkId, status: 'open', payment_status: 'unpaid', url, metadata,
        amount_total: 45_000, currency: 'usd',
        payment_intent: { id: 'pi_t022_open_canceled', status: 'canceled', amount: 45_000, currency: 'usd', created: 1 },
      };
      const retrieve = vi.fn().mockResolvedValue(session);
      const adapter = new StripePaymentProvider(tenant);
      Object.assign(adapter, { stripe: { checkout: { sessions: { retrieve } } } });
      directPayment.linkStatus.mockImplementation(adapter.getPaymentLinkStatus.bind(adapter));

      expect(await service.getInvoicePaymentStatus(invoiceId)).toEqual({
        paymentId: session.payment_intent.id, status: protectedInvoice ? 'pending' : 'cancelled',
        amount: 45_000, currency: 'USD', createdAt: new Date(1000),
      });
      expect(await link()).toMatchObject({ status: 'active' });
      if (protectedInvoice) {
        expect(await service.getActivePaymentLink(invoiceId)).toBeNull();
        expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
        expect(directPayment.reserveLink).not.toHaveBeenCalled();
        expect(await link()).toMatchObject({ status: 'active' });

        retrieve.mockResolvedValue({ ...session, url: null, status: 'expired' });
        expect(await service.getActivePaymentLink(invoiceId)).toBeNull();
        expect(await link()).toMatchObject({ status: 'expired' });
      } else {
        expect(await service.getActivePaymentLink(invoiceId)).toMatchObject({ link_id: linkId, url });
        expect(await db('payment_webhook_events').where({ tenant, invoice_id: invoiceId })).toHaveLength(0);
      }
    });

    async function expectNoCollectionEffects(tenant: string, invoiceId: string, remoteConnectionId?: string) {
      expect(await db('invoice_payments').where({ tenant, invoice_id: invoiceId })).toHaveLength(0);
      expect(await db('credit_allocations').where({ tenant, invoice_id: invoiceId })).toHaveLength(0);
      expect(directPayment.expireLink).not.toHaveBeenCalled();
      if (remoteConnectionId) {
        const commands = await db('algapay_command_outbox').where({ tenant }).select('status', 'payload', 'attempt_count');
        expect(commands).toMatchObject([{ status: 'held_for_credit', attempt_count: 0 }]);
        expect(commands[0].payload).not.toHaveProperty('amount');
        expect(await db('algapay_invoice_delegations').where({ tenant, invoice_id: invoiceId }).first())
          .toMatchObject({ pending_amount_minor: null, hosted_url: null });
        expect(await readRequests(remoteConnectionId)).toHaveLength(0);
      }
    }

    it.each(['amount', 'currency'] as const)('T022 preserves ordinary Stripe public status with mismatched %s', async (field) => {
      const { PaymentService } = await import('../../../../ee/server/src/lib/payments/PaymentService');
      const { StripePaymentProvider } = await import('../../../../ee/server/src/lib/payments/StripePaymentProvider');
      featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
      const tenant = await createTenant(db, 'Ordinary Stripe status');
      const { invoiceId } = await seedCreditInvoice(tenant);
      await db('payment_provider_configs').insert({ tenant, provider_type: 'stripe', is_enabled: true });
      const { externalLinkId, link } = await seedCheckout(tenant, invoiceId);
      const { url } = await link();
      const metadata = { tenant_id: tenant, invoice_id: invoiceId };
      const paymentIntent = {
        id: 'pi_ordinary', status: 'requires_payment_method', created: 1,
        amount: field === 'amount' ? 50_000 : 45_000,
        currency: field === 'currency' ? 'eur' : 'usd',
      };
      const retrieve = vi.fn().mockResolvedValue({
        id: externalLinkId, status: 'open', payment_status: 'unpaid', url, metadata,
        amount_total: 45_000, currency: 'usd', payment_intent: paymentIntent,
      });
      const adapter = new StripePaymentProvider(tenant);
      Object.assign(adapter, { stripe: { checkout: { sessions: { retrieve } } } });
      directPayment.linkStatus.mockImplementation(adapter.getPaymentLinkStatus.bind(adapter));

      const service = await PaymentService.create(tenant);
      expect(await service.getInvoicePaymentStatus(invoiceId)).toEqual({
        paymentId: paymentIntent.id, status: 'requires_action',
        amount: paymentIntent.amount, currency: paymentIntent.currency.toUpperCase(), createdAt: new Date(1000),
      });
      expect(retrieve).toHaveBeenCalledExactlyOnceWith(externalLinkId, { expand: ['payment_intent'] });
      expect(await db('payment_webhook_events').where({ tenant, invoice_id: invoiceId })).toHaveLength(0);
      expect(await db('algapay_command_outbox').where({ tenant })).toHaveLength(0);

      featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, true);
      const protectedFixture = await recoveredCheckoutFixture();
      const protectedLink = await seedCheckout(protectedFixture.tenant, protectedFixture.invoiceId);
      retrieve.mockImplementation(async () => ({
        id: protectedLink.externalLinkId, status: 'open', payment_status: 'unpaid', url,
        metadata: { tenant_id: protectedFixture.tenant, invoice_id: protectedFixture.invoiceId },
        amount_total: 45_000, currency: 'usd', payment_intent: paymentIntent,
      }));
      Object.assign(protectedFixture.service, { provider: adapter });
      for (const flag of [true, false]) {
        featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, flag);
        expect(await protectedFixture.service.getInvoicePaymentStatus(protectedFixture.invoiceId)).toBeNull();
        expect(await protectedLink.link()).toMatchObject({ status: 'active' });
      }
      expect(await db('payment_webhook_events').where({
        tenant: protectedFixture.tenant, invoice_id: protectedFixture.invoiceId, processed: true,
      }).first()).toMatchObject({
        event_data: { data: { object: { id: protectedLink.externalLinkId, payment_intent: paymentIntent.id } } },
      });
    });

    it.each([
      { status: 'processing', legacy: false, failPromotion: false },
      { status: 'succeeded', legacy: false, failPromotion: true },
      { status: 'processing', legacy: true, failPromotion: true },
      { status: 'succeeded', legacy: true, failPromotion: false },
    ] as const)('T022 journals a conflicting scheduled $status intent (legacy=$legacy, fallback=$failPromotion)', async ({
      status, legacy, failPromotion,
    }) => {
      vi.stubEnv('EDITION', 'enterprise');
      vi.stubEnv('NEXT_PUBLIC_EDITION', 'enterprise');
      const tenant = await createTenant(db, 'Conflicting scheduled evidence');
      const { remoteConnectionId } = await connectTenant(tenant);
      const { invoiceId } = await seedCreditInvoice(tenant);
      await db.transaction((trx) => finalizeInvoiceWithKnex(invoiceId, trx, tenant, null));
      await db('payment_provider_configs').insert({ tenant, provider_type: 'stripe', is_enabled: true });
      const { externalLinkId, link } = await seedCheckout(tenant, invoiceId, legacy ? 'cancelled' : 'expire_pending');
      await link().update({ amount: 50_000, metadata: { payment_intent: 'pi_original', ...(legacy ? { replaced: true } : {}) } });
      const receipts = () => db('payment_webhook_events').where({
        tenant, invoice_id: invoiceId, event_type: 'psa.checkout.credit_recovery_read',
      });
      const checkout = {
        sessionId: externalLinkId, metadata: { tenant_id: tenant, invoice_id: invoiceId },
      };
      const evidence: PaymentDetails = {
        paymentId: 'pi_conflict', amount: status === 'succeeded' ? 15_000 : 50_000, currency: 'USD', status, createdAt: new Date(),
        checkout: {
          ...checkout, intentStatus: status, status: 'complete',
          paymentStatus: status === 'succeeded' ? 'paid' : 'unpaid',
        },
      };
      directPayment.linkStatus.mockResolvedValueOnce(evidence);
      const sync = async () => {
        host.clock.advance(60_001);
        await makeEngine().runTenantSync(tenant);
      };
      if (failPromotion) await db.raw(`
        CREATE FUNCTION reject_conflicting_promotion() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'interrupted conflicting receipt promotion'; END; $$;
        CREATE TRIGGER reject_conflicting_promotion AFTER UPDATE ON payment_webhook_events
        FOR EACH ROW WHEN (NEW.event_data #>> '{data,object,payment_intent}' = 'pi_conflict')
        EXECUTE FUNCTION reject_conflicting_promotion();
      `);
      try {
        await sync();
      } finally {
        if (failPromotion) await db.raw('DROP FUNCTION reject_conflicting_promotion() CASCADE');
      }
      expect(await receipts()).toEqual(expect.arrayContaining([expect.objectContaining({
        processed: true, event_data: { data: { object: expect.objectContaining({ payment_intent: 'pi_conflict' }) } },
      })]));
      featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
      directPayment.linkStatus.mockResolvedValue({
        ...evidence, paymentId: 'pi_original', status: 'cancelled', amount: 50_000,
        checkout: { ...checkout, status: 'expired', paymentStatus: 'unpaid', intentStatus: 'canceled' },
      });
      const { PaymentService } = await import('../../../../ee/server/src/lib/payments/PaymentService');
      const restarted = await PaymentService.create(tenant);
      for (let pass = 0; pass < 2; pass++) {
        await sync();
        await expectNoCollectionEffects(tenant, invoiceId, remoteConnectionId);
        expect(await resolveInitialInvoiceEmailBalance(db, tenant, invoiceId)).toMatchObject({ held: true });
        expect(await restarted.getOrCreatePaymentLink(invoiceId)).toBeNull();
        expect(directPayment.reserveLink).not.toHaveBeenCalled();
        expect(directPayment.charge).not.toHaveBeenCalled();
        expect(await resolveInvoiceCollectionOwner({ tenantId: tenant, invoiceId, purpose: 'autopay', knex: db }))
          .toMatchObject({ reason: 'credit-held' });
      }
      expect(await link()).toMatchObject({
        status: legacy ? 'cancelled' : 'expire_pending', metadata: { payment_intent: 'pi_original' },
      });
      if (status === 'succeeded') {
        await postCheckout(tenant, invoiceId, externalLinkId, 'pi_conflict', 15_000);
      } else {
        directPayment.linkStatus.mockResolvedValue({
          ...evidence, status: 'cancelled',
          checkout: { ...checkout, status: 'expired', paymentStatus: 'unpaid', intentStatus: 'canceled' },
        });
      }
      await sync();
      await sync();
      expect(await readRequests(remoteConnectionId)).toEqual([expect.objectContaining({
        amount: status === 'succeeded' ? 30_000 : 45_000,
      })]);
      expect(await db('credit_allocations').where({ tenant, invoice_id: invoiceId })).toHaveLength(1);
      expect(await link()).toMatchObject({ status: status === 'succeeded' ? 'completed' : 'expired' });
    });

    it.each([
      { status: 'processing', inFlight: false },
      { status: 'succeeded', inFlight: false },
      { status: 'processing', inFlight: true },
    ] as const)('T022 retains $status evidence for a completed Checkout (live read $inFlight)', async ({ status, inFlight }) => {
      vi.stubEnv('EDITION', 'enterprise');
      vi.stubEnv('NEXT_PUBLIC_EDITION', 'enterprise');
      const tenant = await createTenant(db, 'Confirmed Checkout evidence');
      const { remoteConnectionId } = await connectTenant(tenant);
      const { invoiceId } = await seedCreditInvoice(tenant);
      await db.transaction((trx) => finalizeInvoiceWithKnex(invoiceId, trx, tenant, null));
      await db('payment_provider_configs').insert({ tenant, provider_type: 'stripe', is_enabled: true });
      const { externalLinkId, link } = await seedCheckout(tenant, invoiceId, 'completed');
      await link().update({
        amount: 50_000, completed_at: new Date(),
        metadata: { expire_state: 'confirmed', payment_intent: 'pi_original' },
      });

      const evidence: PaymentDetails = {
        paymentId: 'pi_conflict', status, currency: 'USD', createdAt: new Date(),
        amount: status === 'processing' ? 50_000 : 15_000,
        checkout: {
          sessionId: externalLinkId, status: 'complete', intentStatus: status,
          paymentStatus: status === 'processing' ? 'unpaid' : 'paid',
          metadata: { tenant_id: tenant, invoice_id: invoiceId },
        },
      };
      const sync = async () => {
        host.clock.advance(60_001);
        await makeEngine().runTenantSync(tenant);
      };
      const receipts = () => db('payment_webhook_events').where({
        tenant, invoice_id: invoiceId, event_type: 'psa.checkout.credit_recovery_read',
      });
      const expectHeld = async () => {
        expect(await db('algapay_command_outbox').where({ tenant }).first())
          .toMatchObject({ status: 'held_for_credit', attempt_count: 0, payload: expect.not.objectContaining({ amount: expect.anything() }) });
        expect(await readRequests(remoteConnectionId)).toEqual([]);
        expect(await db('credit_allocations').where({ tenant, invoice_id: invoiceId })).toHaveLength(0);
        expect(await resolveInitialInvoiceEmailBalance(db, tenant, invoiceId)).toMatchObject({ held: true });
        expect(await resolveInvoiceCollectionOwner({ tenantId: tenant, invoiceId, purpose: 'autopay', knex: db }))
          .toMatchObject({ reason: 'credit-held' });
      };

      const gate = pauseProvider();
      directPayment.linkStatus.mockImplementationOnce(async () => {
        if (inFlight) await gate.wait();
        return evidence;
      });
      const { PaymentService } = await import('../../../../ee/server/src/lib/payments/PaymentService');
      const service = await PaymentService.create(tenant);
      const read = service.getInvoicePaymentStatus(invoiceId);
      try {
        if (inFlight) {
          await Promise.race([gate.ready, read.then(() => { throw new Error('Checkout read did not reach Stripe'); })]);
          expect(await receipts()).toMatchObject([{ processed: false }]);
        } else {
          expect(await read).toBeNull();
        }
        featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
        await postCheckout(tenant, invoiceId, externalLinkId, 'pi_original', 15_000);
        reportPaidCheckout(tenant, invoiceId, externalLinkId, 'pi_original', 15_000);
        if (inFlight) {
          await sync();
          await expectHeld();
        }
      } finally {
        gate.release();
        await read;
      }
      expect(await read).toBeNull();
      expect(await receipts()).toEqual(expect.arrayContaining([expect.objectContaining({
        processed: true, event_data: { data: { object: expect.objectContaining({ payment_intent: 'pi_conflict' }) } },
      })]));

      await sync();
      await expectHeld();
      const cancelled: PaymentDetails = {
        ...evidence, status: 'cancelled', amount: 50_000,
        checkout: { ...evidence.checkout!, status: 'expired', intentStatus: 'canceled', paymentStatus: 'unpaid' },
      };
      directPayment.linkStatus.mockResolvedValue({ ...cancelled, paymentId: 'pi_unrelated' });
      await sync();
      await expectHeld();

      directPayment.linkStatus.mockResolvedValue(cancelled);
      await sync();
      if (status === 'succeeded') {
        await expectHeld();
        await postCheckout(tenant, invoiceId, externalLinkId, 'pi_conflict', 15_000);
      }
      await sync();
      await sync();
      const balance = status === 'succeeded' ? 15_000 : 30_000;
      expect(await readRequests(remoteConnectionId)).toEqual([expect.objectContaining({ amount: balance })]);
      expect(await db('credit_allocations').where({ tenant, invoice_id: invoiceId })).toHaveLength(1);
      expect(await resolveInitialInvoiceEmailBalance(db, tenant, invoiceId)).toMatchObject({ held: false, balanceDueMinor: balance });

      if (inFlight) {
        // The delivery gate still uses the Checkout evidence after the
        // initial-credit command has already been released.
        directPayment.linkStatus.mockResolvedValueOnce({ ...evidence, paymentId: 'pi_late_observation' });
        expect(await service.getInvoicePaymentStatus(invoiceId)).toBeNull();
        expect(await resolveInitialInvoiceEmailBalance(db, tenant, invoiceId))
          .toMatchObject({ held: true, reason: 'stripe-checkout-pending' });
      }
    });

    it.each([
      { interruption: 'reservation', scenario: 'completed' },
      { interruption: 'marker acknowledgement', scenario: 'completed' },
      { interruption: 'marker acknowledgement', scenario: 'competing payment' },
      { interruption: 'marker acknowledgement', scenario: 'legacy replacement' },
      { interruption: 'marker acknowledgement', scenario: 'completion write failure' },
      { interruption: 'marker acknowledgement', scenario: 'posting changed during history' },
    ] as const)('T022 recovers an interrupted paid Checkout read at $interruption ($scenario)', async ({
      interruption, scenario,
    }) => {
      vi.stubEnv('EDITION', 'enterprise');
      vi.stubEnv('NEXT_PUBLIC_EDITION', 'enterprise');
      const tenant = await createTenant(db, 'Interrupted paid Checkout read');
      const { remoteConnectionId } = await connectTenant(tenant);
      const { invoiceId } = await seedCreditInvoice(tenant);
      await db.transaction((trx) => finalizeInvoiceWithKnex(invoiceId, trx, tenant, null));
      await db('payment_provider_configs').insert({ tenant, provider_type: 'stripe', is_enabled: true });
      const legacy = scenario === 'legacy replacement';
      const conflictingHistory = scenario === 'competing payment';
      const active = scenario === 'completion write failure' || scenario === 'posting changed during history';
      const status = legacy ? 'cancelled' : active ? 'active' : 'completed';
      const { externalLinkId, link } = await seedCheckout(tenant, invoiceId, status);
      const { link_id: linkId } = await link();
      await link().update({
        amount: 15_000, completed_at: status === 'completed' ? new Date() : null,
        metadata: {
          ...(legacy ? { replaced: true } : status === 'completed' ? { expire_state: 'confirmed' } : {}),
          payment_intent: 'pi_original',
        },
      });

      const { PaymentService } = await import('../../../../ee/server/src/lib/payments/PaymentService');
      const { StripePaymentProvider } = await import('../../../../ee/server/src/lib/payments/StripePaymentProvider');
      const service = await PaymentService.create(tenant);
      const customer = 'cus_paid_checkout';
      const created = 1_750_000_000;
      const intent = { id: 'pi_original', amount: 15_000, status: 'succeeded', currency: 'usd', customer, created: created + 100 };
      const competing = { ...intent, id: 'pi_competing' };
      const session = {
        id: externalLinkId, customer: { id: customer }, mode: 'payment', status: 'complete',
        payment_status: 'paid', amount_total: 15_000, currency: 'usd', payment_intent: intent,
        created, expires_at: created + 600, metadata: { tenant_id: tenant, invoice_id: invoiceId },
      };
      const history = vi.fn().mockImplementation(async ({ starting_after }) => starting_after
        ? { data: [competing], has_more: false }
        : { data: [intent], has_more: conflictingHistory });
      const retrieve = vi.fn().mockResolvedValue(session);
      const associations = vi.fn().mockImplementation(async ({ payment_intent }) => ({
        data: [{ ...session, customer, payment_intent }], has_more: false,
      }));
      const adapter = new StripePaymentProvider(tenant);
      Object.assign(adapter, { stripe: {
        checkout: { sessions: { retrieve, list: associations } },
        paymentIntents: { list: history },
      } });
      directPayment.linkStatus.mockImplementation(adapter.getPaymentLinkStatus.bind(adapter));
      directPayment.verifiedUnused.mockImplementation(adapter.getVerifiedUnusedCheckout.bind(adapter));

      const observed = () => db('payment_webhook_events').where({
        tenant, invoice_id: invoiceId, event_type: 'psa.checkout.credit_recovery_read',
      });
      const deliver = () => service.getInvoicePaymentStatus(invoiceId).catch((error: Error) => error.message);
      expect(await interruptStripeCheckoutRead((service as unknown as { knex: Knex }).knex, deliver, interruption))
        .toContain('interrupted Checkout read');
      expect(retrieve).not.toHaveBeenCalled();
      const interrupted = await observed().where({ processed: false }).first();
      if (interruption === 'marker acknowledgement') {
        expect(interrupted).toMatchObject({ processing_status: 'processing' });
      } else {
        expect(interrupted).toBeUndefined();
      }

      featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
      await postCheckout(tenant, invoiceId, externalLinkId, intent.id, 15_000);
      const sync = async () => {
        host.clock.advance(60_001);
        await makeEngine().runTenantSync(tenant);
      };
      const expectHeld = async () => {
        expect(await db('algapay_command_outbox').where({ tenant }).first())
          .toMatchObject({ status: 'held_for_credit', payload: expect.not.objectContaining({ amount: expect.anything() }) });
        expect(await resolveInitialInvoiceEmailBalance(db, tenant, invoiceId)).toMatchObject({ held: true });
        expect(await readRequests(remoteConnectionId)).toEqual([]);
        expect(await db('credit_allocations').where({ tenant, invoice_id: invoiceId })).toHaveLength(0);
      };

      if (interruption === 'marker acknowledgement') {
        // A paid snapshot and matching posting are insufficient if Stripe's
        // history cannot positively associate the posted intent with this session.
        history.mockResolvedValueOnce({ data: [], has_more: false });
        await sync();
        await expectHeld();
        expect(await observed().where({ event_id: interrupted.event_id }).first())
          .toMatchObject({ processed: false, processing_status: 'processing' });
      }
      if (legacy) {
        // An older obligation can survive reuse of the link row. Its paid
        // history cannot close a replacement with its own pending read.
        const replacementId = 'cs_t022_legacy_replacement';
        const replacement = {
          external_link_id: replacementId, status: 'expire_pending', amount: 35_000,
          metadata: { expire_state: 'awaiting_checkout_outcome', payment_intent: 'pi_replacement' },
        };
        await link().update(replacement);
        const [receipt] = await db('payment_webhook_events').insert({
          tenant, invoice_id: invoiceId, provider_type: 'stripe', external_event_id: 'evt_replacement_read',
          event_type: 'psa.checkout.credit_recovery_read', processed: false, processing_status: 'processing',
          event_data: { data: { object: { id: replacementId, metadata: {
            invoice_id: invoiceId, tenant_id: tenant, payment_link_id: linkId,
          } } } },
        }).returning('*');
        await sync();
        const current = await db('invoice_payment_links').where({ tenant, link_id: linkId }).first();
        expect({ ...current, amount: Number(current.amount) }).toMatchObject({
          ...replacement, credit_recovery_checkout: null,
        });
        expect(await observed().where({ event_id: interrupted.event_id }).first())
          .toMatchObject({ processed: false, processing_status: 'failed' });
        expect(await observed().where({ event_id: receipt.event_id }).first()).toEqual(receipt);
        await expectHeld();
        return;
      }
      if (scenario === 'completion write failure') {
        await db.raw(`
          CREATE FUNCTION fail_t022_paid_recovery() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN RAISE EXCEPTION 'T022 paid recovery write interrupted'; END; $$;
          CREATE TRIGGER fail_t022_paid_recovery BEFORE UPDATE ON invoice_payment_links
          FOR EACH ROW WHEN (NEW.status = 'completed') EXECUTE FUNCTION fail_t022_paid_recovery();
        `);
        try {
          await sync();
          await expectHeld();
          expect(await link()).toMatchObject({ status });
          expect(await observed().where({ event_id: interrupted.event_id }).first())
            .toMatchObject({ processed: false, processing_status: 'processing' });
        } finally {
          await db.raw('DROP FUNCTION fail_t022_paid_recovery() CASCADE');
        }
      }
      if (scenario === 'posting changed during history') {
        const posting = () => db('invoice_payments').where({ tenant, invoice_id: invoiceId });
        history.mockImplementationOnce(async () => {
          await posting().update({ reference_number: 'pi_unrelated' });
          return { data: [intent], has_more: false };
        });
        await sync();
        await expectHeld();
        expect(await observed().where({ event_id: interrupted.event_id }).first())
          .toMatchObject({ processed: false, processing_status: 'processing' });
        await posting().update({ reference_number: intent.id });
      }
      await sync();
      if (conflictingHistory) {
        expect(history).toHaveBeenCalledWith(expect.objectContaining({ starting_after: intent.id }));
        expect(associations).toHaveBeenCalledWith({ payment_intent: competing.id, limit: 1 });
        expect(await observed().where({ processed: true }).whereRaw(
          "event_data #>> '{data,object,payment_intent}' = ?", [competing.id],
        ).first()).toBeDefined();
        await sync();
        await expectHeld();
        await postCheckout(tenant, invoiceId, externalLinkId, competing.id, 15_000);
      } else if (interruption === 'reservation') {
        expect(history).not.toHaveBeenCalled();
      } else {
        expect(associations).toHaveBeenCalledWith({ payment_intent: intent.id, limit: 1 });
      }

      await sync();
      await sync();
      if (interrupted) {
        expect(await observed().where({ event_id: interrupted.event_id }).first())
          .toMatchObject({ processed: false, processing_status: 'failed' });
      }
      const amount = conflictingHistory ? 15_000 : 30_000;
      expect(await readRequests(remoteConnectionId)).toEqual([expect.objectContaining({ amount })]);
      expect(await db('credit_allocations').where({ tenant, invoice_id: invoiceId })).toHaveLength(1);
      expect(await resolveInitialInvoiceEmailBalance(db, tenant, invoiceId))
        .toMatchObject({ held: false, balanceDueMinor: amount });
    });

    it.each([0, 15_000, 50_000])('T022 reserves and journals the completed creation follow-up before a failed link write (posting %s)', async (posted) => {
      vi.stubEnv('EDITION', 'enterprise');
      vi.stubEnv('NEXT_PUBLIC_EDITION', 'enterprise');
      const tenant = await createTenant(db, 'Interrupted creation follow-up');
      const { remoteConnectionId } = await connectTenant(tenant);
      const { invoiceId } = await seedCreditInvoice(tenant);
      await db.transaction((trx) => finalizeInvoiceWithKnex(invoiceId, trx, tenant, null));
      await db('payment_provider_configs').insert({ tenant, provider_type: 'stripe', is_enabled: true });
      const { externalLinkId, link } = await seedCheckout(tenant, invoiceId, 'checkout_creating');
      const { link_id: linkId } = await link();
      const placeholder = `creating:${linkId}`;
      const metadata = { tenant_id: tenant, invoice_id: invoiceId, payment_link_id: linkId };
      const row = () => db('invoice_payment_links').where({ tenant, link_id: linkId });
      await row().update({
        external_link_id: placeholder, amount: 50_000, expires_at: new Date(0), metadata: { request: { expires_at: 1, metadata } },
      });
      directPayment.reserveLink.mockResolvedValue({
        id: externalLinkId, status: 'complete', payment_status: 'unpaid', payment_intent: null,
        amount_total: 50_000, currency: 'usd', metadata,
      });
      const receipts = () => db('payment_webhook_events').where({
        tenant, invoice_id: invoiceId, event_type: 'psa.checkout.credit_recovery_read',
      });
      const intent = 'pi_creation_follow_up';
      const processing: PaymentDetails = {
        paymentId: intent, status: 'processing', amount: 50_000, currency: 'USD', createdAt: new Date(),
        checkout: { sessionId: externalLinkId, status: 'complete', paymentStatus: 'unpaid', intentStatus: 'processing', metadata },
      };
      let reservedBeforeRead = false;
      directPayment.linkStatus.mockImplementationOnce(async () => {
        reservedBeforeRead = Boolean(await receipts().where({ processed: false })
          .whereRaw("event_data #>> '{data,object,id}' = ?", [externalLinkId]).first());
        return processing;
      });
      const sync = async () => {
        host.clock.advance(60_001);
        await makeEngine().runTenantSync(tenant);
      };
      await db.raw(`
        CREATE FUNCTION reject_creation_follow_up() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'interrupted creation follow-up'; END; $$;
        CREATE TRIGGER reject_creation_follow_up AFTER UPDATE ON invoice_payment_links
        FOR EACH ROW WHEN (NEW.metadata->>'payment_intent' = 'pi_creation_follow_up')
        EXECUTE FUNCTION reject_creation_follow_up();
      `);
      try {
        await sync();
      } finally {
        await db.raw('DROP FUNCTION reject_creation_follow_up() CASCADE');
      }

      expect(reservedBeforeRead).toBe(true);
      expect(await receipts().where({ processed: true }).first()).toMatchObject({
        event_data: { data: { object: { id: externalLinkId, payment_intent: intent } } },
      });
      expect(await row().first()).toMatchObject({
        external_link_id: externalLinkId, status: 'expire_pending', metadata: { payment_intent: null },
      });

      featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
      const expired = { ...processing.checkout!, status: 'expired' as const, intentStatus: undefined };
      directPayment.linkStatus.mockResolvedValue({ ...processing, paymentId: externalLinkId, status: 'cancelled', checkout: expired });
      await sync();
      await sync();
      await expectNoCollectionEffects(tenant, invoiceId, remoteConnectionId);
      expect(await resolveInitialInvoiceEmailBalance(db, tenant, invoiceId)).toMatchObject({ held: true });
      directPayment.linkStatus.mockResolvedValue({
        ...processing, paymentId: 'pi_unrelated', status: 'cancelled', checkout: { ...expired, intentStatus: 'canceled' },
      });
      await sync();
      await expectNoCollectionEffects(tenant, invoiceId, remoteConnectionId);
      const sibling = await seedDraftInvoice(tenant);
      await db('invoice_payments').insert({
        tenant, invoice_id: sibling.invoiceId, payment_id: randomUUID(), amount: 15_000,
        payment_method: 'stripe', reference_number: intent, status: 'completed',
      });
      await sync();
      await expectNoCollectionEffects(tenant, invoiceId, remoteConnectionId);

      if (posted) {
        await postCheckout(tenant, invoiceId, externalLinkId, intent, posted);
      } else {
        directPayment.linkStatus.mockResolvedValue({
          ...processing, status: 'cancelled', checkout: { ...expired, intentStatus: 'canceled' },
        });
      }
      await sync();
      await sync();
      const full = posted === 50_000;
      expect(await row().first()).toMatchObject({ status: posted ? 'completed' : 'expired' });
      expect(await readRequests(remoteConnectionId)).toEqual(full ? [] : [expect.objectContaining({ amount: 45_000 - posted })]);
      expect(await db('credit_allocations').where({ tenant, invoice_id: invoiceId })).toHaveLength(full ? 0 : 1);
    });

    describe.each(['legacy', 'tenant'] as const)('signed %s Stripe expiration route', (route) => {
      async function expirationDelivery(
        tenant: string, invoiceId: string, externalLinkId: string, intent: string | null,
        claim?: { linkId?: string; amount: number },
      ) {
        vi.stubEnv('EDITION', 'enterprise');
        vi.stubEnv('NEXT_PUBLIC_EDITION', 'enterprise');
        const secret = 'whsec_t022_' + tenant;
        vi.stubEnv(`TENANT_${tenant}_stripe_payment_webhook_secret`, secret);
        await db('payment_provider_configs').insert({ tenant, provider_type: 'stripe', is_enabled: true })
          .onConflict(['tenant', 'provider_type']).ignore();
        await db('payment_provider_configs').where({ tenant, provider_type: 'stripe' }).update({
            webhook_secret_vault_path: `tenant/${tenant}/stripe_payment_webhook_secret`,
        });
        const eventId = `evt_${randomUUID()}`;
        const body = JSON.stringify({
          id: eventId, object: 'event', type: 'checkout.session.expired',
          data: { object: {
            id: externalLinkId, status: 'expired', payment_status: 'unpaid', payment_intent: intent,
            ...(claim ? { amount_total: claim.amount, currency: 'usd' } : {}),
            metadata: { tenant_id: tenant, invoice_id: invoiceId, payment_link_id: claim?.linkId },
          } },
        });
        const deliver = async () => {
          const path = '/api/webhooks/stripe/payments' + (route === 'tenant' ? `/${tenant}` : '');
          const request = new NextRequest('http://localhost' + path, {
            method: 'POST', body,
            headers: { 'stripe-signature': Stripe.webhooks.generateTestHeaderString({ payload: body, secret }) },
          });
          if (route === 'tenant') {
            const { POST } = await import('../../app/api/webhooks/stripe/payments/[tenantId]/route');
            return POST(request, { params: Promise.resolve({ tenantId: tenant }) });
          }
          const { POST } = await import('../../app/api/webhooks/stripe/payments/route');
          return POST(request);
        };
        const events = () => db('payment_webhook_events').where({ tenant, external_event_id: eventId });
        return { deliver, events, eventId };
      }

      async function deliverWithEventWriteFault(
        deliver: () => Promise<Response>, faults: { completion?: boolean; failureRecord?: boolean },
      ) {
        ownershipFault.expirationCompletion = faults.completion ?? false;
        ownershipFault.expirationFailureRecord = faults.failureRecord ?? false;
        try {
          return await deliver();
        } finally {
          ownershipFault.expirationCompletion = false;
          ownershipFault.expirationFailureRecord = false;
        }
      }

      function expiredCheckoutEvidence(tenant: string, invoiceId: string, sessionId: string, intent: string): PaymentDetails {
        return {
          paymentId: intent, status: 'cancelled', amount: 45_000, currency: 'USD', createdAt: new Date(),
          checkout: {
            sessionId, status: 'expired', paymentStatus: 'unpaid', intentStatus: 'canceled',
            metadata: { tenant_id: tenant, invoice_id: invoiceId },
          },
        };
      }

      it.each([
        { scenario: 'interrupted reservation', includeLinkId: true },
        { scenario: 'interrupted ordinary Checkout reservation', includeLinkId: false },
        { scenario: 'interrupted at receipt ownership', includeLinkId: false },
        { scenario: 'interrupted at marker acknowledgement', includeLinkId: false },
        { scenario: 'lost receipt owner at marker acknowledgement', includeLinkId: false },
        { scenario: 'live read', includeLinkId: true },
      ])('T022 recovers an unused session after a signed $scenario', async ({ scenario, includeLinkId }) => {
        const tenant = await createTenant(db, 'T022 unused signed expiration');
        const { remoteConnectionId } = await connectTenant(tenant);
        const { invoiceId } = await seedCreditInvoice(tenant);
        await db.transaction((trx) => finalizeInvoiceWithKnex(invoiceId, trx, tenant, null));
        const { externalLinkId, link } = await seedCheckout(tenant, invoiceId, 'expire_pending');
        const { link_id: linkId } = await link();
        await db('invoice_payment_links').where({ tenant, link_id: linkId })
          .update({ metadata: { expire_state: 'awaiting_checkout_outcome' } });

        const metadata = includeLinkId ? { payment_link_id: linkId } : {};
        const { deliver } = await expirationDelivery(tenant, invoiceId, externalLinkId, null, {
          linkId: metadata.payment_link_id, amount: 45_000,
        });
        const { PaymentService } = await import('../../../../ee/server/src/lib/payments/PaymentService');
        const service = await PaymentService.create(tenant);
        const reads = () => db('payment_webhook_events').where({
          tenant, invoice_id: invoiceId, event_type: 'psa.checkout.credit_recovery_read',
        });
        const evidence = expiredCheckoutEvidence(tenant, invoiceId, externalLinkId, externalLinkId);
        const unused: PaymentDetails = {
          ...evidence, checkout: {
            ...evidence.checkout!, intentStatus: undefined,
            metadata: { ...evidence.checkout!.metadata, ...metadata },
          },
        };
        const sync = async () => {
          host.clock.advance(60_001);
          await makeEngine().runTenantSync(tenant);
        };
        const assertHeld = async () => {
          await expectNoCollectionEffects(tenant, invoiceId, remoteConnectionId);
          expect(await resolveInitialInvoiceEmailBalance(db, tenant, invoiceId)).toMatchObject({ held: true });
          expect(directPayment.charge).not.toHaveBeenCalled();
        };
        directPayment.linkStatus.mockResolvedValue(unused);
        if (scenario !== 'live read') {
          const { knex: receiptKnex } = service as unknown as { knex: Knex };
          const markerInterrupted = scenario.endsWith('marker acknowledgement');
          const response = scenario.startsWith('lost receipt owner')
            ? await loseStripeCheckoutReadOwner(db, receiptKnex, deliver)
            : await interruptStripeCheckoutRead(receiptKnex, deliver, markerInterrupted ? 'marker acknowledgement'
              : scenario === 'interrupted at receipt ownership' ? 'ownership' : 'reservation');
          expect(response.status).toBe(503);
          const reservations = await reads();
          expect(reservations).toMatchObject([{
            processed: false, processing_status: 'processing',
            event_data: { data: { object: { id: externalLinkId } } },
          }]);
          if (markerInterrupted) expect(reservations[0].event_data).not.toHaveProperty('checkout_expiration_before_provider');
          expect(directPayment.linkStatus).not.toHaveBeenCalled();
          expect(directPayment.verifiedUnused).not.toHaveBeenCalled();
          await assertHeld();
          featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
          directPayment.linkStatus.mockResolvedValueOnce({ ...unused, amount: 1 });
          await sync();
          await assertHeld();
          if (!includeLinkId) {
            for (const conflictingIds of [
              { payment_link_id: randomUUID(), psa_checkout_reservation: linkId },
              { payment_link_id: linkId, psa_checkout_reservation: randomUUID() },
            ]) {
              directPayment.linkStatus.mockResolvedValueOnce({
                ...unused,
                checkout: { ...unused.checkout!, metadata: { ...unused.checkout!.metadata, ...conflictingIds } },
              });
              await sync();
              await assertHeld();
            }
          }
          if (markerInterrupted) {
            await sync();
            await assertHeld();
            expect(directPayment.verifiedUnused).toHaveBeenCalledExactlyOnceWith(
              externalLinkId, expect.any(Function), expect.any(Function), { capture: expect.any(Function) },
            );
            directPayment.verifiedUnused.mockResolvedValue(unused);
          }
        } else {
          directPayment.verifiedUnused.mockResolvedValue(unused);
          const started = Promise.withResolvers<void>();
          const finish = Promise.withResolvers<PaymentDetails>();
          directPayment.linkStatus.mockImplementationOnce(async () => {
            started.resolve();
            return finish.promise;
          });
          const delivery = deliver();
          try {
            await Promise.race([started.promise, delivery.then(() => {
              throw new Error('Stripe read did not start');
            })]);
            await sync();
            await assertHeld();
            expect(directPayment.verifiedUnused).toHaveBeenCalledExactlyOnceWith(
              externalLinkId, expect.any(Function), expect.any(Function), { capture: expect.any(Function) },
            );
            expect(await reads()).toMatchObject([{ processed: false, processing_status: 'processing' }]);
          } finally {
            finish.resolve(unused);
            await delivery;
          }
        }

        await sync();
        await sync();
        expect(await readRequests(remoteConnectionId)).toEqual([
          expect.objectContaining({ amount: 45_000, amount_remaining: 45_000 }),
        ]);
        const allocations = await db('credit_allocations').where({ tenant, invoice_id: invoiceId });
        expect(allocations.map(({ amount }) => Number(amount))).toEqual([5_000]);
        expect(await link()).toMatchObject({ status: 'expired' });
        expect(await reads().where({ processing_status: 'processing' })).toEqual([]);
        expect(directPayment.charge).not.toHaveBeenCalled();
        if (!scenario.endsWith('marker acknowledgement')) expect((await deliver()).status).toBe(200);
      });

      it.each([
        { status: 'expire_pending', paid: 0, receiptFault: 'none' },
        { status: 'expire_pending', paid: 15_000, receiptFault: 'none' },
        { status: 'expire_pending', paid: 50_000, receiptFault: 'none' },
        { status: 'active', paid: 0, receiptFault: 'none' },
        { status: 'expire_pending', paid: 0, receiptFault: 'promotion' },
        { status: 'expire_pending', paid: 0, receiptFault: 'all' },
      ])('T022 preserves a signed unpaid expiration lookup after a failed $status link write (posted $paid, receipt fault $receiptFault)', async ({ status, paid, receiptFault }) => {
        const tenant = await createTenant(db, 'T022 interrupted expiration lookup');
        const { remoteConnectionId } = await connectTenant(tenant);
        const { invoiceId, creditId } = await seedCreditInvoice(tenant);
        await db.transaction((trx) => finalizeInvoiceWithKnex(invoiceId, trx, tenant, null));
        const { externalLinkId, link } = await seedCheckout(tenant, invoiceId, status);
        const { link_id: linkId } = await link();
        const intent = 'pi_signed_unpaid_lookup';
        const row = () => db('invoice_payment_links').where({ tenant, link_id: linkId });
        if (status === 'expire_pending') {
          await row().update({ metadata: { expire_state: 'awaiting_checkout_outcome' } });
        }
        const { deliver, events } = await expirationDelivery(tenant, invoiceId, externalLinkId, null, { linkId, amount: 50_000 });
        const canceled = expiredCheckoutEvidence(tenant, invoiceId, externalLinkId, intent);
        const checkout = { ...canceled.checkout!, metadata: { tenant_id: tenant, invoice_id: invoiceId, payment_link_id: linkId } };
        const omitted: PaymentDetails = { ...canceled, paymentId: externalLinkId, checkout: { ...checkout, intentStatus: undefined } };
        const processing: PaymentDetails = {
          ...canceled, status: 'processing', checkout: { ...checkout, status: 'complete', intentStatus: 'processing' },
        };
        directPayment.linkStatus.mockResolvedValueOnce(processing).mockResolvedValue(omitted);

        await db.raw(`
          CREATE FUNCTION interrupt_signed_expiration_lookup() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN
            IF NEW.metadata->>'payment_intent' = 'pi_signed_unpaid_lookup' THEN
              RAISE EXCEPTION 'T022 interrupted signed lookup link write';
            END IF;
            IF OLD.status = 'active' AND NEW.status = 'expired' THEN RETURN NULL; END IF;
            RETURN NEW;
          END; $$;
          CREATE TRIGGER interrupt_signed_expiration_lookup BEFORE UPDATE ON invoice_payment_links
          FOR EACH ROW EXECUTE FUNCTION interrupt_signed_expiration_lookup();
        `);
        if (receiptFault !== 'none') {
          await db.raw(`
            CREATE FUNCTION interrupt_signed_expiration_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN RAISE EXCEPTION 'T022 interrupted signed lookup receipt write'; END; $$;
            CREATE TRIGGER interrupt_signed_expiration_receipt BEFORE ${receiptFault === 'all' ? 'INSERT OR UPDATE' : 'UPDATE'} ON payment_webhook_events
            FOR EACH ROW WHEN (NEW.event_type = 'psa.checkout.credit_recovery_read' AND NEW.processed)
            EXECUTE FUNCTION interrupt_signed_expiration_receipt();
          `);
        }
        try {
          expect((await deliver()).status).toBe(503);
          expect(directPayment.linkStatus).toHaveBeenCalledExactlyOnceWith(externalLinkId);
          expect(await events()).toMatchObject([{
            processed: false,
            processing_error: expect.stringContaining(receiptFault === 'all'
              ? 'T022 interrupted signed lookup receipt write' : 'T022 interrupted signed lookup link write'),
          }]);
        } finally {
          await db.raw('DROP FUNCTION interrupt_signed_expiration_lookup() CASCADE');
          if (receiptFault !== 'none') await db.raw('DROP FUNCTION interrupt_signed_expiration_receipt() CASCADE');
        }
        expect((await link()).metadata?.payment_intent).toBeNull();

        featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
        const sync = async () => {
          host.clock.advance(60_001);
          await makeEngine().runTenantSync(tenant);
        };
        const { PaymentService } = await import('../../../../ee/server/src/lib/payments/PaymentService');
        const service = await PaymentService.create(tenant);
        const assertHeld = async () => {
          await expectNoCollectionEffects(tenant, invoiceId, remoteConnectionId);
          expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
          expect(await resolveInvoiceCollectionOwner({ tenantId: tenant, invoiceId, purpose: 'autopay', knex: db }))
            .toMatchObject({ reason: 'credit-held' });
          expect(await resolveInitialInvoiceEmailBalance(db, tenant, invoiceId)).toMatchObject({ held: true });
          expect(directPayment.charge).not.toHaveBeenCalled();
          expect(directPayment.reserveLink).not.toHaveBeenCalled();
        };
        for (let pass = 0; pass < 2; pass++) {
          await sync();
          await assertHeld();
        }
        const observations = () => db('payment_webhook_events').where({
          tenant, invoice_id: invoiceId, event_type: 'psa.checkout.credit_recovery_read',
        });
        directPayment.linkStatus.mockResolvedValue({ ...canceled, paymentId: 'pi_unrelated', checkout });
        await sync();
        await assertHeld();

        // A failed promotion and guarded link write still leave the identity
        // in a completed fallback receipt if the insert succeeds.
        if (receiptFault === 'all') {
          expect(await observations()).toMatchObject([{ processed: false, processing_status: 'processing' }]);
          directPayment.linkStatus.mockResolvedValueOnce(processing);
          await sync();
          await assertHeld();
        }
        expect(await observations().where({ processed: true }).first()).toMatchObject({
          event_data: { data: { object: { id: externalLinkId, payment_intent: intent, metadata: checkout.metadata } } },
        });

        if (paid) {
          reportPaidCheckout(tenant, invoiceId, externalLinkId, intent, paid);
          await sync();
          await assertHeld();
          await postCheckout(tenant, invoiceId, externalLinkId, intent, paid);
          directPayment.linkStatus.mockResolvedValue(omitted);
        } else {
          directPayment.linkStatus.mockResolvedValue({ ...canceled, checkout });
        }
        await sync();
        await sync();
        const collectible = Math.max(0, 45_000 - paid);
        expect(await readRequests(remoteConnectionId)).toEqual(collectible
          ? [expect.objectContaining({ amount: collectible, amount_remaining: collectible })] : []);
        const allocations = await db('credit_allocations').where({ tenant, invoice_id: invoiceId });
        expect(allocations.map(({ amount }) => Number(amount))).toEqual(collectible ? [5_000] : []);
        const credit = await db('credit_tracking').where({ tenant, credit_id: creditId }).first();
        expect(Number(credit.remaining_amount)).toBe(collectible ? 0 : 5_000);
      });

      it.each(['unsubmitted', 'contradictory receipt'])(
        'T022 reconciles an abandoned creation read with a fresh exhausted Stripe search (%s)', async (scenario) => {
          const tenant = await createTenant(db, 'T022 Checkout reservation absence');
          const { remoteConnectionId } = await connectTenant(tenant);
          const { invoiceId, creditId } = await seedCreditInvoice(tenant);
          await db.transaction((trx) => finalizeInvoiceWithKnex(invoiceId, trx, tenant, null));
          const { externalLinkId, link } = await seedCheckout(tenant, invoiceId, 'checkout_creating');
          const { link_id: linkId } = await link();
          const placeholder = `creating:${linkId}`;
          const metadata = { tenant_id: tenant, invoice_id: invoiceId, psa_checkout_reservation: linkId };
          const request = { customer: 'cus_unsubmitted', expires_at: 1, metadata };
          const row = () => db('invoice_payment_links').where({ tenant, link_id: linkId });
          await row().update({
            external_link_id: placeholder, url: '', amount: 50_000, expires_at: new Date(1000), metadata: { request },
          });
          const { PaymentService } = await import('../../../../ee/server/src/lib/payments/PaymentService');
          const { StripePaymentProvider } = await import('../../../../ee/server/src/lib/payments/StripePaymentProvider');
          const adapter = new StripePaymentProvider(tenant);
          const create = vi.fn();
          const list = vi.fn(async (_params: Stripe.Checkout.SessionListParams): Promise<{
            data: { id: string; customer?: string; metadata: Record<string, string> }[];
            has_more?: boolean;
          }> => ({ data: [{ id: 'cs_unrelated', metadata: {} }], has_more: false }));
          Object.assign(adapter, { stripe: {
            customers: { retrieve: vi.fn().mockResolvedValue({ id: request.customer }) },
            checkout: { sessions: { create, list } },
          } });
          directPayment.reserveLink.mockImplementation(adapter.submitReservedCheckout.bind(adapter));

          const sync = async () => {
            host.clock.advance(60_001);
            await makeEngine().runTenantSync(tenant);
          };
          const expectHeld = async () => {
            expect(await row().first()).toMatchObject({ status: 'checkout_creating', external_link_id: placeholder });
            await expectNoCollectionEffects(tenant, invoiceId, remoteConnectionId);
          };
          await expirationDelivery(tenant, invoiceId, externalLinkId, null);
          const worker = await PaymentService.create(tenant);
          const gate = pauseProvider();
          list.mockImplementationOnce(async () => {
            await gate.wait();
            throw new Error('T022 interrupted creation pagination');
          });
          const interrupted = expect(worker.recoverExpiredCheckoutCreations(invoiceId)).rejects.toThrow(/interrupted creation pagination/);
          try {
            await Promise.race([gate.ready, interrupted]);
            await sync();
            await expectHeld();
            expect(await db('payment_webhook_events').where({
              tenant, invoice_id: invoiceId, event_type: 'psa.checkout.credit_recovery_read',
            })).toMatchObject([{ processed: false, processing_status: 'processing' }]);
          } finally {
            gate.release();
            await interrupted;
          }

          featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
          list.mockResolvedValueOnce({ data: [{ id: 'cs_other_page', metadata: {} }], has_more: true })
            .mockRejectedValueOnce(new Error('T022 incomplete creation pagination'));
          await sync();
          expect(list).toHaveBeenLastCalledWith({ customer: request.customer, limit: 100, starting_after: 'cs_other_page' });
          await expectHeld();
          list.mockResolvedValueOnce({ data: [] });
          await sync();
          await expectHeld();

          if (scenario === 'contradictory receipt') {
            const { deliver } = await expirationDelivery(tenant, invoiceId, externalLinkId, null, { linkId, amount: 50_000 });
            expect((await deliver()).status).toBe(503);
          } else {
            list.mockResolvedValueOnce({
              data: [{ id: externalLinkId, customer: request.customer, metadata: { ...metadata, invoice_id: randomUUID() } }],
              has_more: false,
            });
            await sync();
            await expectHeld();
            list.mockResolvedValueOnce({
              data: [
                { id: externalLinkId, customer: request.customer, metadata },
                { id: 'cs_duplicate_reservation', customer: request.customer, metadata },
              ],
              has_more: false,
            });
            await sync();
            await expectHeld();
            list.mockImplementationOnce(async () => {
              await row().update({ amount: 49_000 });
              return { data: [], has_more: false };
            });
            await sync();
            await expectHeld();
            await row().update({ amount: 50_000 });
          }
          list.mockResolvedValueOnce({ data: [{ id: 'cs_last_cursor', metadata: {} }], has_more: true })
            .mockResolvedValueOnce({ data: [], has_more: false });
          await sync();
          expect(list).toHaveBeenLastCalledWith({ customer: request.customer, limit: 100, starting_after: 'cs_last_cursor' });
          await sync();
          expect(create).not.toHaveBeenCalled();
          if (scenario === 'contradictory receipt') {
            await expectHeld();
          } else {
            expect(await row().first()).toMatchObject({ status: 'expired', external_link_id: placeholder });
            expect(await db('payment_webhook_events').where({
              tenant, invoice_id: invoiceId, event_type: 'checkout.session.expired',
            })).toEqual([]);
            const allocations = await db('credit_allocations').where({ tenant, invoice_id: invoiceId });
            expect(allocations.map(({ amount }) => Number(amount))).toEqual([5_000]);
            const credit = await db('credit_tracking').where({ tenant, credit_id: creditId }).first();
            expect(Number(credit.remaining_amount)).toBe(0);
            expect(await readRequests(remoteConnectionId)).toEqual([expect.objectContaining({ amount: 45_000 })]);
          }
        },
      );

      it.each(['abandoned', 'live'])('T022 recovers an unused creation after a %s read and signed expiration', async (state) => {
        const tenant = await createTenant(db, 'T022 unused Checkout creation');
        const { remoteConnectionId } = await connectTenant(tenant);
        const { invoiceId, creditId } = await seedCreditInvoice(tenant);
        await db.transaction((trx) => finalizeInvoiceWithKnex(invoiceId, trx, tenant, null));
        const { externalLinkId, link } = await seedCheckout(tenant, invoiceId, 'checkout_creating');
        const { link_id: linkId } = await link();
        const placeholder = `creating:${linkId}`;
        const metadata = { tenant_id: tenant, invoice_id: invoiceId, psa_checkout_reservation: linkId };
        const request = { expires_at: 1, metadata };
        const row = () => db('invoice_payment_links').where({ tenant, link_id: linkId });
        await row().update({
          external_link_id: placeholder, amount: 50_000, expires_at: new Date(0), metadata: { request },
        });
        const session = {
          id: externalLinkId, status: 'expired', payment_status: 'unpaid', payment_intent: null,
          amount_total: 50_000, currency: 'usd', metadata,
        };
        const { PaymentService } = await import('../../../../ee/server/src/lib/payments/PaymentService');
        const worker = await PaymentService.create(tenant);
        const gate = pauseProvider();
        directPayment.reserveLink.mockResolvedValue(session).mockImplementationOnce(async () => {
          if (state === 'live') await gate.wait();
          throw new Error('T022 interrupted unused creation read');
        });
        const interrupted = expect(worker.recoverExpiredCheckoutCreations(invoiceId)).rejects.toThrow(/interrupted unused creation read/);
        const sync = async () => {
          host.clock.advance(60_001);
          await makeEngine().runTenantSync(tenant);
        };
        const expectHeld = async () => {
          expect(await row().first()).toMatchObject({ external_link_id: placeholder, status: 'checkout_creating' });
          await expectNoCollectionEffects(tenant, invoiceId, remoteConnectionId);
          expect(directPayment.charge).not.toHaveBeenCalled();
        };
        const { deliver, events } = await expirationDelivery(tenant, invoiceId, externalLinkId, null, {
          linkId, amount: 50_000,
        });
        try {
          if (state === 'live') await Promise.race([gate.ready, interrupted]);
          else await interrupted;
          await sync();
          await expectHeld();
          expect((await deliver()).status).toBe(503);
          featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
          if (state === 'live') {
            await sync();
            await expectHeld();
            expect(await db('payment_webhook_events').where({
              tenant, invoice_id: invoiceId, event_type: 'psa.checkout.credit_recovery_read',
            })).toMatchObject([{ processed: false, processing_status: 'processing' }]);
          }
        } finally {
          gate.release();
          await interrupted;
        }

        directPayment.reserveLink.mockResolvedValueOnce({ ...session, amount_total: 45_000 });
        await sync();
        await expectHeld();
        await sync();
        await sync();

        expect(await row().first()).toMatchObject({
          external_link_id: externalLinkId, status: 'expired', metadata: { payment_intent: null },
        });
        expect(await events()).toMatchObject([{ processed: false, processing_status: 'failed' }]);
        const allocations = await db('credit_allocations').where({ tenant, invoice_id: invoiceId });
        expect(allocations.map(({ amount }) => Number(amount))).toEqual([5_000]);
        const credit = await db('credit_tracking').where({ tenant, credit_id: creditId }).first();
        expect(Number(credit.remaining_amount)).toBe(0);
        expect(await readRequests(remoteConnectionId)).toEqual([expect.objectContaining({ amount: 45_000 })]);
        expect(directPayment.reserveLink.mock.calls.every((args) => args[2] === true)).toBe(true);
        expect(directPayment.createLink).not.toHaveBeenCalled();
        expect(directPayment.charge).not.toHaveBeenCalled();
      });

      it.each(['enabled', 'expirationLink'] as const)('retries an unknown protection lookup (%s) after persisting failure', async (fault) => {
        featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
        const tenant = await createTenant(db, 'Unknown Stripe expiration protection');
        const { invoiceId } = await seedCreditInvoice(tenant);
        const { externalLinkId, link } = await seedCheckout(tenant, invoiceId);
        const { deliver, events } = await expirationDelivery(tenant, invoiceId, externalLinkId, 'pi_unknown');
        ownershipFault[fault] = true;
        let failure;
        try {
          failure = await deliver();
        } finally {
          ownershipFault[fault] = false;
        }
        expect(await events().first()).toMatchObject({ processed: false, processing_status: 'failed' });
        expect(await link()).toMatchObject({ status: 'active' });
        expect(failure.status).toBe(503);
        expect(await failure.json()).toMatchObject({ received: true, processed: false });

        const replay = await deliver();
        expect(replay.status).toBe(200);
        expect(await replay.json()).toMatchObject({ processed: true, paymentRecorded: false });
        expect(await events()).toMatchObject([{ processed: true, processing_status: 'completed' }]);
        expect(await link()).toMatchObject({ status: 'expired' });
      });

      it.each(['provider lookup', 'final outstanding read'])('acknowledges an ordinary flag-off expiration failure (%s)', async (fault) => {
        featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
        const tenant = await createTenant(db, 'Ordinary Stripe expiration');
        const { invoiceId } = await seedCreditInvoice(tenant);
        const { externalLinkId, link } = await seedCheckout(tenant, invoiceId, 'expire_pending');
        await link().update({ metadata: { expire_state: 'awaiting_checkout_outcome', payment_intent: 'pi_ordinary' } });
        expect(await db('algapay_invoice_delegations').where({ tenant, invoice_id: invoiceId })).toHaveLength(0);
        const { deliver, events } = await expirationDelivery(tenant, invoiceId, externalLinkId, 'pi_ordinary');
        if (fault === 'provider lookup') {
          directPayment.linkStatus.mockRejectedValue(new Error('Synthetic Stripe lookup failure'));
        } else {
          directPayment.linkStatus.mockImplementationOnce(async () => {
            ownershipFault.expirationLinkOnce = true;
            return null;
          });
        }

        let response;
        try {
          response = await deliver();
        } finally {
          ownershipFault.expirationLinkOnce = false;
        }
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ received: true, processed: false });
        expect(await link()).toMatchObject({ status: 'expire_pending' });
        expect(await events().first()).toMatchObject({
          processed: false, processing_status: 'failed',
          processing_error: fault === 'provider lookup'
            ? 'Checkout payment outcome is still uncertain'
            : expect.stringMatching(/^select .*unavailable_expiration_link_lookup/),
        });
      });

      it.each([
        { status: 'creating', paid: 0, collectible: 45_000, duringRead: false },
        { status: 'checkout_creating', paid: 15_000, collectible: 30_000, duringRead: true },
        { status: 'creating', paid: 50_000, collectible: 0, duringRead: false },
        { status: 'checkout_creating', paid: 0, collectible: 45_000, duringRead: false, signedOmission: true },
        { status: 'creating', paid: 0, collectible: 45_000, duringRead: false, providerOnly: true },
        { status: 'checkout_creating', paid: 15_000, collectible: 30_000, duringRead: false, providerOnly: true },
        { status: 'creating', paid: 50_000, collectible: 0, duringRead: false, providerOnly: true },
      ])('T022 recovers a $status claim after a failed intent write ($collectible cents, no webhook $providerOnly, signed omission $signedOmission)', async ({
        status, paid, collectible, duringRead, signedOmission, providerOnly,
      }) => {
        const tenant = await createTenant(db, 'T022 protected Stripe creation receipt');
        authContext.tenant = tenant;
        sendInvoiceEmail.mockClear();
        const { remoteConnectionId } = await connectTenant(tenant);
        const { invoiceId, creditId, clientId, profileId } = await seedCreditInvoice(tenant, { profile: true });
        await db.transaction((trx) => finalizeInvoiceWithKnex(invoiceId, trx, tenant, null));
        const { autopay, paymentMethodId } = await seedDirectEnrollment(tenant, clientId, profileId!);
        const { externalLinkId, link } = await seedCheckout(tenant, invoiceId, status);
        const { link_id: linkId } = await link();
        const request = { expires_at: 1, metadata: { tenant_id: tenant, invoice_id: invoiceId, psa_checkout_reservation: linkId } };
        const row = () => db('invoice_payment_links').where({ tenant, link_id: linkId });
        await row().update({
          external_link_id: `creating:${linkId}`, amount: 50_000, expires_at: new Date(0),
          metadata: { request },
        });
        const intent = 'pi_t022_creation_receipt';
        const { deliver, events } = await expirationDelivery(tenant, invoiceId, externalLinkId, intent, {
          linkId, amount: 50_000,
        });
        const { PaymentService } = await import('../../../../ee/server/src/lib/payments/PaymentService');
        const failWrite = async () => {
          await db.raw(`
            CREATE FUNCTION fail_t022_creation_intent() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN RAISE EXCEPTION 'T022 interrupted creation intent write'; END; $$;
            CREATE TRIGGER fail_t022_creation_intent AFTER UPDATE OF metadata ON invoice_payment_links
            FOR EACH ROW WHEN (NEW.metadata->>'payment_intent' = 'pi_t022_creation_receipt')
            EXECUTE FUNCTION fail_t022_creation_intent();
          `);
          try {
            if (providerOnly) {
              const worker = await PaymentService.create(tenant);
              await expect(worker.recoverExpiredCheckoutCreations(invoiceId)).rejects.toThrow(/interrupted creation intent write/);
              expect(await events()).toHaveLength(0);
            } else {
              expect((await deliver()).status).toBe(503);
              expect(await events()).toMatchObject([{
                processed: false, processing_status: 'failed',
                processing_error: expect.stringContaining(duringRead
                  ? 'Checkout creation outcome is still uncertain'
                  : 'T022 interrupted creation intent write'),
                event_data: { data: { object: { id: externalLinkId, payment_intent: intent } } },
              }]);
            }
            expect(await row().first()).toMatchObject({ status, metadata: { request } });
          } finally {
            await db.raw('DROP FUNCTION fail_t022_creation_intent() CASCADE');
          }
        };
        const omitted = {
          id: externalLinkId, status: 'expired', payment_status: 'unpaid', payment_intent: null,
          amount_total: 50_000, currency: 'usd', metadata: request.metadata,
        };
        directPayment.reserveLink.mockResolvedValue(omitted);
        const cancellation = expiredCheckoutEvidence(tenant, invoiceId, externalLinkId, intent);
        const omission = {
          ...cancellation, paymentId: externalLinkId,
          checkout: { ...cancellation.checkout!, intentStatus: undefined },
        };
        directPayment.linkStatus.mockResolvedValue(omission);
        if (providerOnly) {
          directPayment.reserveLink.mockResolvedValueOnce({ ...omitted, status: 'complete', payment_intent: intent });
          await failWrite();
        } else if (duringRead) {
          directPayment.reserveLink.mockImplementationOnce(async () => {
            await failWrite();
            featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
            return omitted;
          });
        } else {
          await failWrite();
          featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
        }
        const sync = async () => {
          host.clock.advance(60_001);
          await makeEngine().runTenantSync(tenant);
        };
        if (signedOmission) {
          const unpaid = await expirationDelivery(tenant, invoiceId, externalLinkId, null, { linkId, amount: 50_000 });
          expect((await unpaid.deliver()).status).toBe(503);
        }
        await sync();
        if (signedOmission) expect(directPayment.reserveLink).not.toHaveBeenCalled();
        else expect(directPayment.reserveLink.mock.calls).toEqual(
          Array.from({ length: providerOnly ? 2 : 1 }, () => [request, linkId, true, expect.any(Function)]),
        );
        const attemptId = randomUUID();
        await db('invoice_autopay_attempts').insert({
          tenant, invoice_id: invoiceId, attempt_id: attemptId, billing_profile_id: profileId,
          payment_method_id: paymentMethodId, attempt_number: 1, status: 'scheduled',
          scheduled_for: new Date(), amount: 50_000, currency: 'USD', provider_type: 'stripe', idempotency_key: attemptId,
        });
        const service = await PaymentService.create(tenant);
        const expectHeld = async () => {
          await expectNoCollectionEffects(tenant, invoiceId, remoteConnectionId);
          expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
          await expect(autopay.executeAttempt(attemptId)).rejects.toThrow(/credit resolution/);
          expect(await runWithTenant(tenant, () => sendInvoiceEmailAction([invoiceId])))
            .toMatchObject({ results: [{ success: false, reason: 'algapay-credit-resolution-pending' }] });
          expect(sendInvoiceEmail).not.toHaveBeenCalled();
          expect(directPayment.createLink).not.toHaveBeenCalled();
          expect(directPayment.charge).not.toHaveBeenCalled();
        };
        await expectHeld();
        if (providerOnly) {
          expect(await db('payment_webhook_events').where({ tenant, invoice_id: invoiceId }))
            .toMatchObject([{
              processed: true, event_type: 'psa.checkout.credit_recovery_read',
              event_data: { data: { object: { id: externalLinkId, payment_intent: intent } } },
            }]);
          featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
          await sync();
          await expectHeld();
        }
        directPayment.linkStatus.mockResolvedValue({ ...cancellation, paymentId: 'pi_unrelated' });
        await sync();
        await expectHeld();
        await autopay.disenroll(profileId!, 'test_revoked', null);
        await autopay.cancelAttemptById(attemptId);

        if (paid) {
          await postCheckout(tenant, invoiceId, externalLinkId, intent, paid);
          directPayment.linkStatus.mockResolvedValue(omission);
        } else {
          directPayment.linkStatus.mockResolvedValue(cancellation);
        }
        await sync();
        await sync();
        expect(await events()).toMatchObject(providerOnly ? [] : [{ processed: false, processing_status: 'failed' }]);
        expect(directPayment.reserveLink.mock.calls.every((args) => args[2] === true)).toBe(true);
        expect(await readRequests(remoteConnectionId)).toEqual(collectible
          ? [expect.objectContaining({ amount: collectible, amount_remaining: collectible })] : []);
        const allocations = await db('credit_allocations').where({ tenant, invoice_id: invoiceId });
        expect(allocations.map((entry) => Number(entry.amount))).toEqual(collectible ? [5_000] : []);
        const credit = await db('credit_tracking').where({ tenant, credit_id: creditId }).first();
        expect(Number(credit.remaining_amount)).toBe(collectible ? 0 : 5_000);
      });

      describe.each(['active', 'expire_pending'])('T022 %s Checkout receipt recovery', (status) => {
        it.each([
          { duringRead: false, paid: 0, collectible: 45_000, providerPaid: false },
          { duringRead: false, paid: 15_000, collectible: 30_000, providerPaid: false },
          { duringRead: true, paid: 15_000, collectible: 30_000, providerPaid: true },
          { duringRead: true, paid: 50_000, collectible: 0, providerPaid: true },
        ])('holds after an interrupted evidence write (during read $duringRead, collectible $collectible)',
          async ({ duringRead, paid, collectible, providerPaid }) => {
            const tenant = await createTenant(db, 'T022 protected Stripe receipt recovery');
            const { remoteConnectionId } = await connectTenant(tenant);
            const { invoiceId, creditId } = await seedCreditInvoice(tenant);
            await db.transaction((trx) => finalizeInvoiceWithKnex(invoiceId, trx, tenant, null));
            const { externalLinkId, link } = await seedCheckout(tenant, invoiceId, status);
            const { link_id: linkId } = await link();
            const intent = 'pi_t022_protected_receipt';
            const { deliver, events } = await expirationDelivery(tenant, invoiceId, externalLinkId, intent, {
              linkId, amount: 45_000,
            });
            const cancellation = expiredCheckoutEvidence(tenant, invoiceId, externalLinkId, intent);
            const omission = {
              ...cancellation, paymentId: externalLinkId,
              checkout: { ...cancellation.checkout!, intentStatus: undefined },
            };
            const failWrite = async () => {
              await db.raw(`
                CREATE FUNCTION fail_t022_protected_intent_write() RETURNS trigger LANGUAGE plpgsql AS $$
                BEGIN RAISE EXCEPTION 'T022 interrupted protected intent write'; END; $$;
                CREATE TRIGGER fail_t022_protected_intent_write AFTER UPDATE OF metadata ON invoice_payment_links
                FOR EACH ROW WHEN (NEW.metadata->>'payment_intent' = 'pi_t022_protected_receipt')
                EXECUTE FUNCTION fail_t022_protected_intent_write();
              `);
              try {
                expect((await deliver()).status).toBe(503);
                expect(await events()).toMatchObject([{
                  processed: false, processing_status: 'failed',
                  processing_error: expect.stringContaining('T022 interrupted protected intent write'),
                }]);
                expect(await link()).toMatchObject({ status });
                expect((await link()).metadata?.payment_intent).toBeUndefined();
              } finally {
                await db.raw('DROP TRIGGER fail_t022_protected_intent_write ON invoice_payment_links; DROP FUNCTION fail_t022_protected_intent_write()');
              }
            };
            const sync = async () => {
              host.clock.advance(60_001);
              await makeEngine().runTenantSync(tenant);
            };
            const allocations = () => db('credit_allocations').where({ tenant, invoice_id: invoiceId });
            const tracking = () => db('credit_tracking').where({ tenant, credit_id: creditId }).first();
            const expectHeld = async () => {
              await expectNoCollectionEffects(tenant, invoiceId, remoteConnectionId);
              expect(Number((await tracking()).remaining_amount)).toBe(5_000);
              expect(await resolveInitialInvoiceEmailBalance(db, tenant, invoiceId)).toMatchObject({ held: true });
              expect(directPayment.createLink).not.toHaveBeenCalled();
              expect(directPayment.charge).not.toHaveBeenCalled();
            };

            directPayment.linkStatus.mockResolvedValue(omission);
            if (duringRead) {
              directPayment.linkStatus.mockImplementationOnce(async () => {
                await failWrite();
                return omission;
              });
            } else {
              await failWrite();
            }
            await sync();
            expect(await events()).toHaveLength(1);
            await expectHeld();
            featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
            await sync();
            await expectHeld();
            directPayment.linkStatus.mockResolvedValue({ ...cancellation, paymentId: 'pi_other' });
            await sync();
            await expectHeld();

            if (providerPaid) {
              reportPaidCheckout(tenant, invoiceId, externalLinkId, intent, paid);
              await sync();
              await expectHeld();
              await postCheckout(tenant, invoiceId, externalLinkId, intent, paid);
              directPayment.linkStatus.mockResolvedValue(omission);
            } else if (paid) {
              const { PaymentService } = await import('../../../../ee/server/src/lib/payments/PaymentService');
              const service = await PaymentService.create(tenant);
              const event = {
                eventId: 'evt_t022_receipt_intent_paid', eventType: 'payment_intent.succeeded', provider: 'stripe' as const,
                payload: {}, invoiceId, paymentIntentId: intent, amount: paid, currency: 'USD', status: 'succeeded' as const,
              };
              directPayment.linkStatus.mockResolvedValue(omission);
              expect(await service.processWebhookEvent(event)).toMatchObject({ success: true, paymentRecorded: true });
              expect(await service.processWebhookEvent(event)).toMatchObject({ success: true, paymentRecorded: false });
            } else {
              directPayment.linkStatus.mockResolvedValue(cancellation);
            }
            await sync();
            await sync();
            expect(await readRequests(remoteConnectionId)).toEqual(collectible
              ? [expect.objectContaining({ amount: collectible, amount_remaining: collectible })]
              : []);
            expect((await allocations()).map((entry) => Number(entry.amount))).toEqual(collectible ? [5_000] : []);
            expect(Number((await tracking()).remaining_amount)).toBe(collectible ? 0 : 5_000);
            expect(await db('invoice_payments').where({ tenant, invoice_id: invoiceId })).toHaveLength(paid ? 1 : 0);
            expect(await events()).toHaveLength(1);
          },
        );
      });

      it.each(['unrelated session', 'different link', 'conflicting intent'] as const)(
        'T022 scopes protected receipts to the original Checkout identity (%s)',
        async (scenario) => {
          const tenant = await createTenant(db, 'T022 Stripe expiration receipt identity');
          const { remoteConnectionId } = await connectTenant(tenant);
          const { invoiceId } = await seedCreditInvoice(tenant);
          await db.transaction((trx) => finalizeInvoiceWithKnex(invoiceId, trx, tenant, null));
          const { externalLinkId, link } = await seedCheckout(tenant, invoiceId);
          const { link_id: linkId } = await link();
          const exact = expiredCheckoutEvidence(tenant, invoiceId, externalLinkId, 'pi_receipt');
          if (scenario === 'conflicting intent') {
            directPayment.linkStatus.mockResolvedValue(null);
            const first = await expirationDelivery(tenant, invoiceId, externalLinkId, exact.paymentId);
            expect((await first.deliver()).status).toBe(503);
          }
          const other = await expirationDelivery(
            tenant, invoiceId, scenario === 'unrelated session' ? 'cs_unrelated' : externalLinkId, 'pi_other',
            { linkId: scenario === 'different link' ? randomUUID() : linkId, amount: 45_000 },
          );
          await other.deliver();
          expect(await other.events()).toHaveLength(1);

          featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
          directPayment.linkStatus.mockResolvedValue(scenario === 'conflicting intent' ? exact : {
            ...exact, paymentId: externalLinkId, checkout: { ...exact.checkout!, intentStatus: undefined },
          });
          await makeEngine().runTenantSync(tenant);
          if (scenario === 'conflicting intent') {
            await expectNoCollectionEffects(tenant, invoiceId, remoteConnectionId);
            expect(await link()).toMatchObject({ status: 'expire_pending', metadata: { payment_intent: exact.paymentId } });
          } else {
            expect(await link()).toMatchObject({ status: 'expired' });
            expect(await readRequests(remoteConnectionId)).toEqual([expect.objectContaining({ amount: 45_000 })]);
          }
        },
      );

      async function seedUnobservedLegacyCheckout() {
        const tenant = await createTenant(db, 'T022 observed legacy Stripe intent');
        const { connectionId, remoteConnectionId } = await connectTenant(tenant);
        const { invoiceId, creditId } = await seedCreditInvoice(tenant);
        await db.transaction((trx) => finalizeInvoiceWithKnex(invoiceId, trx, tenant, null));
        const { externalLinkId, link } = await seedCheckout(tenant, invoiceId, 'cancelled');
        const { link_id: linkId } = await link();
        const row = () => db('invoice_payment_links').where({ tenant, link_id: linkId });
        const intent = 'pi_observed_legacy';
        const obligation = { session_id: externalLinkId, payment_intent: null };
        await row().update({ metadata: { replaced: true }, credit_recovery_checkout: obligation });
        return {
          tenant, connectionId, remoteConnectionId, invoiceId, creditId, externalLinkId, row, intent, obligation,
          evidence: expiredCheckoutEvidence(tenant, invoiceId, externalLinkId, intent),
          ...await expirationDelivery(tenant, invoiceId, externalLinkId, intent),
        };
      }

      it.each([
        { paid: 0, unrelated: 0, collectible: 45_000 },
        { paid: 15_000, unrelated: 0, collectible: 30_000 },
        { paid: 50_000, unrelated: 0, collectible: 0 },
        { paid: 15_000, unrelated: 1_000, collectible: 29_000 },
      ])('T022 retains a newly observed legacy intent through fresh sync and releases $collectible cents after resolution',
        async ({ paid, unrelated, collectible }) => {
          const { tenant, connectionId, remoteConnectionId, invoiceId, creditId, externalLinkId, row, intent,
            obligation, evidence, deliver, events } = await seedUnobservedLegacyCheckout();
          const observed = { ...obligation, payment_intent: intent };
          const commands = () => db('algapay_command_outbox').where({
            tenant, operation: ALGAPAY_OPERATION_PAYMENT_REQUEST_PUBLISH,
          });
          const allocations = () => db('credit_allocations').where({ tenant, invoice_id: invoiceId });
          const tracking = () => db('credit_tracking').where({ tenant, credit_id: creditId }).first();
          const originalCheckout = evidence.checkout!;
          const omitIntent = { ...evidence, paymentId: externalLinkId, checkout: { ...originalCheckout, intentStatus: undefined } };
          const sync = async () => {
            host.clock.advance(60_001);
            await makeEngine().runTenantSync(tenant);
          };
          const expectHeld = async () => {
            expect((await row().first()).credit_recovery_checkout).toEqual(observed);
            expect(await commands()).toMatchObject([{ status: 'held_for_credit', attempt_count: 0 }]);
            expect((await commands().first()).payload).not.toHaveProperty('amount');
            expect(await allocations()).toHaveLength(0);
            expect(Number((await tracking()).remaining_amount)).toBe(5_000);
            expect(await readRequests(remoteConnectionId)).toHaveLength(0);
            expect(await makeEngine().dispatchOutbox(tenant, connectionId)).toMatchObject({ claimed: 0 });
            const invoice = await db('invoices').where({ tenant, invoice_id: invoiceId }).first();
            expect((await getInvoiceEmailLinkContext(tenant, invoice, { knex: db })).paymentUrl).toBeUndefined();
            expect(await resolveInitialInvoiceEmailBalance(db, tenant, invoiceId))
              .toMatchObject({ held: true, reason: 'algapay-credit-resolution-pending' });
            expect(directPayment.createLink).not.toHaveBeenCalled();
            expect(directPayment.charge).not.toHaveBeenCalled();
          };

          let recoveryAtProviderRead: unknown;
          directPayment.linkStatus.mockImplementationOnce(async () => {
            recoveryAtProviderRead = (await row().first()).credit_recovery_checkout;
            if (paid === 50_000) throw new Error('Stripe read interrupted after intent persistence');
            return { ...evidence, status: 'processing', checkout: { ...originalCheckout, intentStatus: 'processing' } };
          });
          expect((await deliver()).status).toBe(503);
          expect(await events()).toMatchObject([{ processed: false, processing_status: 'failed' }]);
          expect((await row().first()).credit_recovery_checkout).toEqual(observed);
          expect(recoveryAtProviderRead).toEqual(observed);
          await expectHeld();

          directPayment.linkStatus.mockClear();
          directPayment.linkStatus.mockResolvedValue(omitIntent);
          await sync();
          await expectHeld();
          featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
          await sync();
          await expectHeld();
          expect(directPayment.linkStatus.mock.calls).toEqual([[externalLinkId], [externalLinkId]]);

          directPayment.linkStatus.mockRejectedValueOnce(new Error('Stripe read interrupted'));
          await sync();
          await expectHeld();
          directPayment.linkStatus.mockResolvedValue({ ...evidence, paymentId: 'pi_different' });
          await sync();
          await expectHeld();

          if (paid) {
            reportPaidCheckout(tenant, invoiceId, externalLinkId, intent, paid);
            await sync();
            await expectHeld();
            if (unrelated) {
              await postCheckout(tenant, invoiceId, 'cs_unrelated', 'pi_unrelated', unrelated);
              await sync();
              await expectHeld();
            }
            await postCheckout(tenant, invoiceId, externalLinkId, intent, paid);
            directPayment.linkStatus.mockResolvedValue(omitIntent);
          } else {
            directPayment.linkStatus.mockResolvedValue(evidence);
          }
          await sync();
          const released = await commands();
          await sync();
          expect((await row().first()).credit_recovery_checkout).toBeNull();
          expect((await allocations()).map((entry) => Number(entry.amount))).toEqual(collectible ? [5_000] : []);
          expect(Number((await tracking()).remaining_amount)).toBe(collectible ? 0 : 5_000);
          expect(released).toMatchObject(collectible
            ? [{ status: 'succeeded', payload: { amount: collectible } }]
            : [{ status: 'cancelled' }]);
          expect(await commands()).toEqual(released);
          expect(await readRequests(remoteConnectionId)).toEqual(collectible
            ? [expect.objectContaining({ amount: collectible, amount_remaining: collectible })]
            : []);
          expect(directPayment.charge).not.toHaveBeenCalled();
        },
      );

      async function failLegacyIntentWrite() {
        await db.raw(`
          CREATE FUNCTION fail_t022_intent_write() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN RAISE EXCEPTION 'T022 interrupted legacy intent write'; END; $$;
          CREATE TRIGGER fail_t022_intent_write AFTER UPDATE OF credit_recovery_checkout ON invoice_payment_links
          FOR EACH ROW WHEN (NEW.credit_recovery_checkout->>'payment_intent' = 'pi_observed_legacy')
          EXECUTE FUNCTION fail_t022_intent_write();
        `);
        return () => db.raw('DROP TRIGGER fail_t022_intent_write ON invoice_payment_links; DROP FUNCTION fail_t022_intent_write()');
      }

      it.each([0, 15_000, 50_000])('T022 recovers a failed legacy expiration lookup write without redelivery (paid %s)', async (paid) => {
        const { tenant, invoiceId, row, obligation, intent, evidence, externalLinkId, remoteConnectionId } =
          await seedUnobservedLegacyCheckout();
        const { deliver, events } = await expirationDelivery(tenant, invoiceId, externalLinkId, null);
        directPayment.linkStatus.mockResolvedValueOnce({
          ...evidence, status: 'processing', checkout: { ...evidence.checkout!, intentStatus: 'processing' },
        });
        const restore = await failLegacyIntentWrite();
        try {
          expect((await deliver()).status).toBe(503);
          expect(await events()).toMatchObject([{
            processed: false, processing_status: 'failed',
            processing_error: expect.stringContaining('T022 interrupted legacy intent write'),
          }]);
          expect((await row().first()).credit_recovery_checkout).toEqual(obligation);
        } finally {
          await restore();
        }
        const sync = async () => {
          host.clock.advance(60_001);
          await makeEngine().runTenantSync(tenant);
        };
        const omitted = {
          ...evidence, paymentId: externalLinkId, checkout: { ...evidence.checkout!, intentStatus: undefined },
        };
        directPayment.linkStatus.mockResolvedValue(omitted);
        await sync();
        await expectNoCollectionEffects(tenant, invoiceId, remoteConnectionId);
        expect(await db('payment_webhook_events').where({
          tenant, invoice_id: invoiceId, event_type: 'psa.checkout.credit_recovery_read',
        })).toMatchObject([{
          processed: true, event_data: { data: { object: { id: externalLinkId, payment_intent: intent } } },
        }]);
        featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
        await sync();
        await expectNoCollectionEffects(tenant, invoiceId, remoteConnectionId);
        directPayment.linkStatus.mockResolvedValue({ ...evidence, paymentId: 'pi_unrelated' });
        await sync();
        await expectNoCollectionEffects(tenant, invoiceId, remoteConnectionId);
        expect(directPayment.linkStatus.mock.calls).toEqual(Array.from({ length: 4 }, () => [externalLinkId]));

        if (paid) {
          await postCheckout(tenant, invoiceId, externalLinkId, intent, paid);
          directPayment.linkStatus.mockResolvedValue(omitted);
        } else {
          directPayment.linkStatus.mockResolvedValue(evidence);
        }
        await sync();
        await sync();
        expect(await events()).toMatchObject([{ processed: false, processing_status: 'failed' }]);
        expect(await row().first()).toMatchObject({
          status: paid ? 'completed' : 'expired', credit_recovery_checkout: null,
        });
        const balance = Math.max(0, 45_000 - paid);
        expect(await readRequests(remoteConnectionId)).toEqual(balance ? [expect.objectContaining({ amount: balance })] : []);
        expect(await db('credit_allocations').where({ tenant, invoice_id: invoiceId }).pluck('amount').then((values) => values.map(Number)))
          .toEqual(balance ? [5_000] : []);
        expect(directPayment.createLink).not.toHaveBeenCalled();
        expect(directPayment.charge).not.toHaveBeenCalled();
      });

      it.each([false, true])('T022 preserves a concurrent webhook observation during a scheduled read (failed write %s)', async (failWrite) => {
        const { tenant, row, obligation, intent, deliver, evidence, externalLinkId, remoteConnectionId } =
          await seedUnobservedLegacyCheckout();
        let responseStatus: number | undefined;
        directPayment.linkStatus.mockImplementationOnce(async () => {
          // The worker has already read the null obligation. Finish the webhook before returning stale evidence.
          responseStatus = (await deliver()).status;
          return {
            ...evidence, paymentId: externalLinkId, checkout: { ...evidence.checkout!, intentStatus: undefined },
          };
        }).mockResolvedValue({
          ...evidence, status: 'processing', checkout: { ...evidence.checkout!, intentStatus: 'processing' },
        });
        const removeFault = failWrite ? await failLegacyIntentWrite() : undefined;
        try {
          await makeEngine().runTenantSync(tenant);
        } finally {
          await removeFault?.();
        }
        expect(responseStatus).toBe(503);
        expect(directPayment.linkStatus.mock.calls).toEqual(failWrite ? [[externalLinkId]] : [[externalLinkId], [externalLinkId]]);
        expect((await row().first()).credit_recovery_checkout).toEqual({
          ...obligation, payment_intent: failWrite ? null : intent,
        });
        expect(await readRequests(remoteConnectionId)).toHaveLength(0);
        expect(await db('algapay_command_outbox').where({ tenant }).first()).toMatchObject({ status: 'held_for_credit' });
      });

      it.each([
        { paid: 0, collectible: 45_000 },
        { paid: 15_000, collectible: 30_000 },
        { paid: 50_000, collectible: 0 },
      ])('T022 recovers a failed protected legacy intent write without redelivery ($collectible cents)', async ({ paid, collectible }) => {
        const { tenant, invoiceId, externalLinkId, remoteConnectionId, creditId, row, obligation, intent, deliver, events, evidence } =
          await seedUnobservedLegacyCheckout();
        const removeFault = await failLegacyIntentWrite();
        try {
          expect((await deliver()).status).toBe(503);
          expect(await events()).toMatchObject([{
            processed: false, processing_status: 'failed',
            processing_error: expect.stringContaining('T022 interrupted legacy intent write'),
          }]);
          expect(directPayment.linkStatus).not.toHaveBeenCalled();
          expect((await row().first()).credit_recovery_checkout).toEqual(obligation);
        } finally {
          await removeFault();
        }
        const sync = async () => {
          host.clock.advance(60_001);
          await makeEngine().runTenantSync(tenant);
        };
        const commands = () => db('algapay_command_outbox').where({ tenant });
        const allocations = () => db('credit_allocations').where({ tenant, invoice_id: invoiceId });
        const tracking = () => db('credit_tracking').where({ tenant, credit_id: creditId }).first();
        const expectHeld = async () => {
          expect(await readRequests(remoteConnectionId)).toHaveLength(0);
          expect(await commands()).toMatchObject([{ status: 'held_for_credit', attempt_count: 0 }]);
          expect((await commands().first()).payload).not.toHaveProperty('amount');
          expect(await allocations()).toHaveLength(0);
          expect(Number((await tracking()).remaining_amount)).toBe(5_000);
        };
        const omitIntent = {
          ...evidence, paymentId: externalLinkId, checkout: { ...evidence.checkout!, intentStatus: undefined },
        };
        directPayment.linkStatus.mockResolvedValue(omitIntent);
        await sync();
        await expectHeld();
        featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
        await sync();
        await expectHeld();
        directPayment.linkStatus.mockResolvedValue({
          ...evidence, paymentId: 'pi_unrelated',
        });
        await sync();
        await expectHeld();
        if (paid) {
          directPayment.linkStatus.mockResolvedValue(omitIntent);
          await postCheckout(tenant, invoiceId, externalLinkId, intent, paid);
        } else {
          directPayment.linkStatus.mockResolvedValue(evidence);
        }
        await sync();
        const released = await commands();
        await sync();
        expect(await commands()).toEqual(released);
        expect((await row().first()).credit_recovery_checkout).toBeNull();
        expect(released).toMatchObject(collectible
          ? [{ status: 'succeeded', payload: { amount: collectible } }]
          : [{ status: 'cancelled' }]);
        expect(await readRequests(remoteConnectionId)).toEqual(collectible
          ? [expect.objectContaining({ amount: collectible, amount_remaining: collectible })]
          : []);
        expect((await allocations()).map((entry) => Number(entry.amount))).toEqual(collectible ? [5_000] : []);
        expect(Number((await tracking()).remaining_amount)).toBe(collectible ? 0 : 5_000);
        expect(directPayment.charge).not.toHaveBeenCalled();
        expect(await events()).toMatchObject([{ processed: false, processing_status: 'failed' }]);
      });

      it.each(['replacement session', 'intervening intent', 'resolved obligation'] as const)(
        'T022 respects a concurrent %s at the legacy intent write',
        async (race) => {
          const { row, obligation, intent, deliver, evidence, externalLinkId, eventId } = await seedUnobservedLegacyCheckout();
          const changes = {
            'replacement session': "external_link_id = 'cs_new', status = 'active', metadata = '{\"payment_intent\":\"pi_new\"}'",
            'intervening intent': "credit_recovery_checkout = credit_recovery_checkout || '{\"payment_intent\":\"pi_intervening\"}'",
            'resolved obligation': "credit_recovery_checkout = NULL, status = 'expired'",
          };
          // Change the link after the webhook reads it, when it records the protection receipt.
          await db.raw(`
            CREATE FUNCTION change_t022_intent_snapshot() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
              UPDATE invoice_payment_links SET ${changes[race]}
              WHERE tenant = NEW.tenant AND external_link_id = '${externalLinkId}';
              RETURN NEW;
            END; $$;
            CREATE TRIGGER change_t022_intent_snapshot AFTER UPDATE OF event_data ON payment_webhook_events
            FOR EACH ROW WHEN (NEW.external_event_id = '${eventId}')
            EXECUTE FUNCTION change_t022_intent_snapshot();
          `);
          directPayment.linkStatus.mockResolvedValue({
            ...evidence, status: 'processing', checkout: { ...evidence.checkout!, intentStatus: 'processing' },
          });
          try {
            expect((await deliver()).status).toBe(race === 'resolved obligation' ? 200 : 503);
          } finally {
            await db.raw('DROP TRIGGER change_t022_intent_snapshot ON payment_webhook_events; DROP FUNCTION change_t022_intent_snapshot()');
          }
          if (race === 'replacement session') {
            expect(await row().first()).toMatchObject({
              external_link_id: 'cs_new', status: 'active', metadata: { payment_intent: 'pi_new' },
              credit_recovery_checkout: { ...obligation, payment_intent: intent },
            });
            expect(directPayment.linkStatus).toHaveBeenCalledExactlyOnceWith(externalLinkId);
          } else {
            expect((await row().first()).credit_recovery_checkout).toEqual(race === 'intervening intent'
              ? { ...obligation, payment_intent: 'pi_intervening' } : null);
            expect(directPayment.linkStatus).not.toHaveBeenCalled();
          }
        },
      );

      it.each(['unchanged', 'replaced before delivery', 'replaced during reconciliation'])(
        'retries the original obligation across rollback and resolves the same event (%s)',
        async (scenario) => {
          const tenant = await createTenant(db, 'Legacy Stripe expiration');
          const { invoiceId } = await seedCreditInvoice(tenant);
          const { externalLinkId, link } = await seedCheckout(tenant, invoiceId, 'cancelled');
          const intent = 'pi_legacy_expiration';
          const obligation = { session_id: externalLinkId, payment_intent: intent };
          await link().update({ metadata: {}, credit_recovery_checkout: obligation });
          const { link_id: linkId } = await link();
          const row = () => db('invoice_payment_links').where({ tenant, link_id: linkId }).first();
          const replacement = {
            external_link_id: `cs_${randomUUID()}`, status: 'active',
            url: 'https://checkout.stripe.com/replacement', metadata: { payment_intent: 'pi_replacement' },
          };
          if (scenario === 'replaced before delivery') await row().update(replacement);
          const { deliver, events } = await expirationDelivery(tenant, invoiceId, externalLinkId, intent);
          const evidence: PaymentDetails = {
            paymentId: intent, status: 'cancelled', amount: 45_000, currency: 'USD', createdAt: new Date(),
            checkout: {
              sessionId: externalLinkId, status: 'expired', paymentStatus: 'unpaid', intentStatus: 'canceled',
              metadata: { tenant_id: tenant, invoice_id: invoiceId },
            },
          };
          const assertRetry = async () => {
            const response = await deliver();
            expect(response.status).toBe(503);
            expect(await response.json()).toMatchObject({ received: true, processed: false });
            expect(await events()).toMatchObject([{ processed: false, processing_status: 'failed' }]);
            expect(await row()).toMatchObject({
              ...(scenario === 'unchanged' ? { status: 'cancelled', external_link_id: externalLinkId } : replacement),
              credit_recovery_checkout: obligation,
            });
          };

          if (scenario === 'replaced during reconciliation') {
            directPayment.linkStatus.mockImplementationOnce(async () => {
              await row().update(replacement);
              return evidence;
            });
          }
          await assertRetry();
          featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
          // Same session but evidence for another intent cannot release the hold.
          directPayment.linkStatus.mockResolvedValue({ ...evidence, paymentId: 'pi_other' });
          await assertRetry();
          directPayment.linkStatus.mockResolvedValue(evidence);
          const completionFailure = await deliverWithEventWriteFault(deliver, { completion: true });
          expect(await row()).toMatchObject({ credit_recovery_checkout: null });
          expect(completionFailure.status).toBe(503);
          expect(await completionFailure.json()).toMatchObject({ received: true, processed: false });
          const replayFailure = await deliverWithEventWriteFault(deliver, { completion: true });
          expect(replayFailure.status).toBe(503);
          expect(await replayFailure.json()).toMatchObject({ received: true, processed: false });
          for (let delivery = 0; delivery < 2; delivery++) {
            const response = await deliver();
            expect(response.status).toBe(200);
            expect(await response.json()).toMatchObject({ received: true, processed: true, paymentRecorded: false });
          }
          expect(directPayment.linkStatus.mock.calls).toEqual([[externalLinkId], [externalLinkId], [externalLinkId]]);
          expect(await events()).toMatchObject([{ processed: true, processing_status: 'completed', processing_error: null }]);
          expect(await row()).toMatchObject({
            ...(scenario === 'unchanged' ? { status: 'expired', external_link_id: externalLinkId } : replacement),
            credit_recovery_checkout: null,
          });
          expect(await db('invoice_payments').where({ tenant, invoice_id: invoiceId })).toHaveLength(0);
          expect(await db('credit_allocations').where({ tenant, invoice_id: invoiceId })).toHaveLength(0);
        },
      );

      it.each(['reconciliation write', 'final outstanding read'] as const)(
        'requests redelivery after a protected %s fails',
        async (fault) => {
          const tenant = await createTenant(db, 'Protected Stripe expiration');
          await connectTenant(tenant, { enabledCapabilities: { card: true } });
          const { invoiceId } = await seedCreditInvoice(tenant);
          await db.transaction((trx) => finalizeInvoiceWithKnex(invoiceId, trx, tenant, null));
          const command = () => db('algapay_command_outbox').where({ tenant }).first();
          expect(await command()).toMatchObject({ status: 'held_for_credit' });
          featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);

          const { externalLinkId, link } = await seedCheckout(tenant, invoiceId);
          const intent = 'pi_protected_expiration';
          const { deliver, events } = await expirationDelivery(tenant, invoiceId, externalLinkId, intent);
          const evidence: PaymentDetails = {
            paymentId: intent, status: 'cancelled', amount: 45_000, currency: 'USD', createdAt: new Date(),
            checkout: {
              sessionId: externalLinkId, status: 'expired', paymentStatus: 'unpaid', intentStatus: 'canceled',
              metadata: { tenant_id: tenant, invoice_id: invoiceId },
            },
          };
          directPayment.linkStatus.mockImplementationOnce(async () => {
            // Arm only after protection and the pending transition have been established.
            ownershipFault.expirationLinkOnce = true;
            return fault === 'reconciliation write' ? evidence : null;
          });
          let failure;
          try {
            failure = await deliver();
          } finally {
            ownershipFault.expirationLinkOnce = false;
          }
          expect(await events()).toMatchObject([{
            processed: false, processing_status: 'failed',
            processing_error: expect.stringMatching(fault === 'reconciliation write'
              ? /^update .*unavailable_expiration_link_lookup/
              : /^select .*unavailable_expiration_link_lookup/),
          }]);
          expect(await link()).toMatchObject({
            status: 'expire_pending', metadata: { payment_intent: intent, expire_state: 'awaiting_checkout_outcome' },
          });
          expect(failure.status).toBe(503);
          expect(await failure.json()).toMatchObject({ received: true, processed: false });

          directPayment.linkStatus.mockResolvedValue(evidence);
          const replay = await deliver();
          expect(replay.status).toBe(200);
          expect(await replay.json()).toMatchObject({ received: true, processed: true, paymentRecorded: false });
          expect(await events()).toMatchObject([{ processed: true, processing_status: 'completed', processing_error: null }]);
          expect(await link()).toMatchObject({ status: 'expired' });
          expect(await command()).toMatchObject({ status: 'held_for_credit' });
          expect(await db('invoice_payments').where({ tenant, invoice_id: invoiceId })).toHaveLength(0);
          expect(await db('credit_allocations').where({ tenant, invoice_id: invoiceId })).toHaveLength(0);
        },
      );

      it.each([
        { protection: 'protected', status: 503 },
        { protection: 'ordinary', status: 200 },
      ])('reports the $protection expiration completion write failure with HTTP $status', async ({ protection, status }) => {
        const tenant = await createTenant(db, 'Stripe expiration completion write failure');
        const connection = protection === 'protected' ? await connectTenant(tenant, { enabledCapabilities: { card: true } }) : undefined;
        const { invoiceId } = await seedCreditInvoice(tenant);
        if (connection) {
          await db.transaction((trx) => finalizeInvoiceWithKnex(invoiceId, trx, tenant, null));
          expect(await db('algapay_command_outbox').where({ tenant }).first()).toMatchObject({ status: 'held_for_credit' });
        } else {
          featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
        }

        const { externalLinkId, link } = await seedCheckout(tenant, invoiceId, 'expire_pending');
        const intent = 'pi_completion_write_failure';
        await link().update({ metadata: { expire_state: 'awaiting_checkout_outcome', payment_intent: intent } });
        const { deliver, events, eventId } = await expirationDelivery(tenant, invoiceId, externalLinkId, intent);
        directPayment.linkStatus.mockResolvedValueOnce(expiredCheckoutEvidence(tenant, invoiceId, externalLinkId, intent));
        for (let attempt = 0; attempt < 2; attempt++) {
          const failure = await deliverWithEventWriteFault(deliver, { completion: true });
          expect(await link()).toMatchObject({ status: 'expired' });
          expect(await events()).toMatchObject([{
            external_event_id: eventId, processed: false, processing_status: 'failed',
            processing_error: expect.stringMatching(/^update "payment_webhook_events".*unavailable_expiration_completion/),
          }]);
          expect(failure.status).toBe(status);
          expect(await failure.json()).toMatchObject({ received: true, processed: false });
          // Roll back the feature after the first delivery has closed the session.
          featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
        }

        const replay = await deliver();
        expect(replay.status).toBe(200);
        expect(await replay.json()).toMatchObject({ received: true, processed: true, paymentRecorded: false, eventId });
        const completed = await events();
        expect(completed).toMatchObject([{ processed: true, processing_status: 'completed', processing_error: null }]);
        const duplicate = await deliver();
        expect(duplicate.status).toBe(200);
        expect(await duplicate.json()).toMatchObject({ received: true, processed: true, paymentRecorded: false, eventId });
        expect(await events()).toEqual(completed);
        expect(directPayment.linkStatus).toHaveBeenCalledExactlyOnceWith(externalLinkId);
        await expectNoCollectionEffects(tenant, invoiceId, connection?.remoteConnectionId);
      });

      it.each([
        { scenario: 'protected', protectedInvoice: true, amount: 45_000, status: 503 },
        { scenario: 'ordinary', protectedInvoice: false, amount: 45_000, status: 200 },
        { scenario: 'wrong amount', protectedInvoice: true, amount: 50_000, status: 200 },
      ])('classifies completion failure for a $scenario creation claim', async ({ protectedInvoice, amount, status }) => {
        const tenant = await createTenant(db, 'Stripe expiration creation claim');
        const connection = protectedInvoice ? await connectTenant(tenant, { enabledCapabilities: { card: true } }) : undefined;
        const { invoiceId } = await seedCreditInvoice(tenant);
        if (connection) await db.transaction((trx) => finalizeInvoiceWithKnex(invoiceId, trx, tenant, null));
        featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);

        const { externalLinkId, link } = await seedCheckout(tenant, invoiceId, 'checkout_creating');
        const { link_id: linkId } = await link();
        const row = () => db('invoice_payment_links').where({ tenant, link_id: linkId }).first();
        await row().update({ external_link_id: `creating:${linkId}` });
        const { deliver, events, eventId } = await expirationDelivery(tenant, invoiceId, externalLinkId, null, { linkId, amount });
        // A claim outside credit recovery closes only against Stripe's own view.
        const open = openCheckout(tenant, invoiceId, externalLinkId, amount, 'https://checkout.stripe.com/closed');
        directPayment.linkStatus.mockResolvedValue({ ...open, status: 'cancelled', checkout: {
          ...open.checkout!, status: 'expired', url: null,
          metadata: { ...open.checkout!.metadata, payment_link_id: linkId },
        } });
        const failure = await deliverWithEventWriteFault(deliver, { completion: true });
        expect(await row()).toMatchObject(amount === 45_000
          ? { external_link_id: externalLinkId, status: 'expired' }
          : { external_link_id: `creating:${linkId}`, status: 'checkout_creating' });
        expect(await events()).toMatchObject([{
          external_event_id: eventId, processed: false, processing_status: 'failed',
          processing_error: expect.stringContaining('unavailable_expiration_completion'),
        }]);
        expect(failure.status).toBe(status);
        expect(await failure.json()).toMatchObject({ received: true, processed: false });

        const replay = await deliver();
        expect(replay.status).toBe(200);
        expect(await replay.json()).toMatchObject({ received: true, processed: true, paymentRecorded: false, eventId });
        expect(await events()).toMatchObject([{ processed: true, processing_status: 'completed', processing_error: null }]);
        if (protectedInvoice) expect(directPayment.linkStatus).not.toHaveBeenCalled();
        else expect(directPayment.linkStatus).toHaveBeenCalledExactlyOnceWith(externalLinkId);
        await expectNoCollectionEffects(tenant, invoiceId, connection?.remoteConnectionId);
      });

      it.each(['reconciliation', 'completion'] as const)('returns HTTP 503 when recording the protected %s error also fails', async (phase) => {
        const tenant = await createTenant(db, 'Stripe expiration failure bookkeeping');
        const { remoteConnectionId } = await connectTenant(tenant, { enabledCapabilities: { card: true } });
        const { invoiceId } = await seedCreditInvoice(tenant);
        await db.transaction((trx) => finalizeInvoiceWithKnex(invoiceId, trx, tenant, null));
        featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);

        const { externalLinkId, link } = await seedCheckout(tenant, invoiceId, 'expire_pending');
        const intent = 'pi_expiration_failure_record';
        await link().update({ metadata: { expire_state: 'awaiting_checkout_outcome', payment_intent: intent } });
        const { deliver, events, eventId } = await expirationDelivery(tenant, invoiceId, externalLinkId, intent);
        const evidence = expiredCheckoutEvidence(tenant, invoiceId, externalLinkId, intent);
        if (phase === 'completion') directPayment.linkStatus.mockResolvedValueOnce(evidence);
        const failure = await deliverWithEventWriteFault(deliver, {
          completion: phase === 'completion', failureRecord: true,
        });
        expect(await link()).toMatchObject({ status: phase === 'completion' ? 'expired' : 'expire_pending' });
        expect(await events()).toMatchObject([{ external_event_id: eventId, processed: false, processing_status: 'processing' }]);
        expect(failure.status).toBe(503);
        expect(await failure.json()).toMatchObject({ received: true, processed: false });

        directPayment.linkStatus.mockResolvedValueOnce(evidence);
        const replay = await deliver();
        expect(replay.status).toBe(200);
        expect(await replay.json()).toMatchObject({ received: true, processed: true, paymentRecorded: false, eventId });
        expect(await events()).toMatchObject([{ processed: true, processing_status: 'completed', processing_error: null }]);
        expect(await link()).toMatchObject({ status: 'expired' });
        expect(directPayment.linkStatus.mock.calls).toEqual(
          Array.from({ length: phase === 'completion' ? 1 : 2 }, () => [externalLinkId]),
        );
        await expectNoCollectionEffects(tenant, invoiceId, remoteConnectionId);
      });

      it.each([
        'no obligation', 'different session', 'different tenant', 'different invoice',
        'different intent', 'displaced with different intent',
      ])(
        'ignores a cancelled link with %s',
        async (scenario) => {
          const tenant = await createTenant(db, 'Unrelated Stripe expiration');
          const { invoiceId } = await seedCreditInvoice(tenant);
          const { externalLinkId, link } = await seedCheckout(tenant, invoiceId, 'cancelled');
          const intent = 'pi_legacy_expiration';
          const obligation = scenario === 'no obligation' ? null : {
            session_id: scenario === 'different session' ? 'cs_other' : externalLinkId,
            payment_intent: intent,
          };
          await link().update({ metadata: { replaced: true }, credit_recovery_checkout: obligation });
          const deliveryTenant = scenario === 'different tenant' ? await createTenant(db, 'Other tenant') : tenant;
          const deliveryInvoice = deliveryTenant !== tenant || scenario === 'different invoice'
            ? (await seedCreditInvoice(deliveryTenant)).invoiceId : invoiceId;
          const { link_id: linkId } = await link();
          const row = () => db('invoice_payment_links').where({ tenant, link_id: linkId }).first();
          const displaced = scenario === 'displaced with different intent';
          const currentSession = displaced ? 'cs_replacement' : externalLinkId;
          if (displaced) await row().update({ external_link_id: currentSession, metadata: { payment_intent: 'pi_other' } });
          const { deliver } = await expirationDelivery(
            deliveryTenant, deliveryInvoice, externalLinkId, displaced || scenario === 'different intent' ? 'pi_other' : intent,
          );

          const response = await deliver();
          expect(response.status).toBe(200);
          expect(await response.json()).toMatchObject({ processed: true, paymentRecorded: false });
          expect(await row()).toMatchObject({
            external_link_id: currentSession, status: 'cancelled', credit_recovery_checkout: obligation,
          });
          expect(directPayment.linkStatus).not.toHaveBeenCalled();
        },
      );
    });

    it.each(['create', 'reuse'])('T022 verifies the provider net amount on recovered Checkout %s after rollback', async (operation) => {
      const { tenant, invoiceId, service } = await recoveredCheckoutFixture();
      const links = () => db('invoice_payment_links').where({ tenant, invoice_id: invoiceId });
      const expiresAt = new Date(Date.now() + 60 * 60 * 1000);
      const url = 'https://checkout.stripe.com/verified-recovered';
      let sessionId = 'cs_t022_verified_recovered';
      if (operation === 'reuse') {
        const existing = await seedCheckout(tenant, invoiceId);
        sessionId = existing.externalLinkId;
        await links().where({ external_link_id: sessionId }).update({ expires_at: expiresAt, url });
      }
      directPayment.reserveLink.mockResolvedValue({ id: sessionId, status: 'open', url });
      const gross = openCheckout(tenant, invoiceId, sessionId, 50_000, url);
      directPayment.linkStatus.mockResolvedValue(gross);
      featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);

      expect(await service.getOrCreatePaymentLink(invoiceId, { verifyCollection: true })).toBeNull();
      expect(await service.getActivePaymentLink(invoiceId, { verifyCollection: true })).toBeNull();
      const paymentStatus = await service.getInvoicePaymentStatus(invoiceId);
      expect(paymentStatus).toMatchObject({ status: 'pending', paymentId: sessionId });
      expect(paymentStatus).not.toHaveProperty('checkout');
      const active = await links().first();
      expect(active).toMatchObject({ external_link_id: sessionId, status: 'active', amount: 45_000 });
      const net = openCheckout(tenant, invoiceId, sessionId, 45_000, url);
      const evidence = net.checkout!;
      for (const invalid of [
        { ...net, checkout: undefined },
        { ...net, currency: 'EUR' },
        { ...net, checkout: { ...evidence, url: 'https://checkout.stripe.com/wrong-url' } },
        { ...net, checkout: { ...evidence, sessionId: 'cs_other' } },
        { ...net, checkout: { ...evidence, metadata: { ...evidence.metadata, payment_link_id: randomUUID() } } },
        { ...net, checkout: { ...evidence, paymentStatus: 'paid' as const } },
        { ...net, checkout: { ...evidence, intentStatus: 'processing' } },
        { ...net, status: 'cancelled' as const, checkout: { ...evidence, sessionId: 'cs_other', status: 'expired' as const } },
      ]) {
        directPayment.linkStatus.mockResolvedValue(invalid);
        expect(await service.getActivePaymentLink(invoiceId)).toBeNull();
        expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
        expect(await links().first()).toMatchObject({ link_id: active.link_id, status: 'active' });
      }
      directPayment.linkStatus.mockResolvedValue(net);
      expect(await service.getInvoicePaymentStatus(invoiceId)).not.toHaveProperty('checkout');
      expect(await service.getActivePaymentLink(invoiceId)).toMatchObject({ link_id: active.link_id, url });
      expect(await service.getOrCreatePaymentLink(invoiceId)).toMatchObject({ paymentLinkId: active.link_id, url });
      expect(await links()).toHaveLength(1);
      expect(directPayment.reserveLink).toHaveBeenCalledTimes(operation === 'create' ? 1 : 0);
      expect(directPayment.expireLink).not.toHaveBeenCalled();

      directPayment.linkStatus.mockResolvedValue({
        ...net, status: 'cancelled', checkout: { ...evidence, status: 'expired', url: null },
      });
      expect(await service.getActivePaymentLink(invoiceId)).toBeNull();
      expect(await links().first()).toMatchObject({ link_id: active.link_id, status: 'expired' });
      expect(directPayment.reserveLink).toHaveBeenCalledTimes(operation === 'create' ? 1 : 0);
      await expectCheckoutLedger(tenant, invoiceId, []);
    });

    it.each([
      { enabled: true, outcome: 'omitted', posted: 0, remainder: 0 },
      { enabled: false, outcome: 'omitted', posted: 0, remainder: 0 },
      { enabled: false, outcome: 'unrelated cancellation', posted: 0, remainder: 0 },
      { enabled: false, outcome: 'exact cancellation', posted: 0, remainder: 45_000 },
      { enabled: false, outcome: 'paid unposted', posted: 0, remainder: 0 },
      { enabled: false, outcome: 'partial posting', posted: 15_000, remainder: 30_000 },
      { enabled: false, outcome: 'full posting', posted: 45_000, remainder: 0 },
      { enabled: false, outcome: 'exact cancellation', posted: 0, remainder: 45_000, observer: 'invoice status' },
      { enabled: false, outcome: 'omission after matching webhook', posted: 15_000, remainder: 30_000, observer: 'invoice status' },
      { enabled: false, outcome: 'omission after matching webhook', posted: 45_000, remainder: 0, observer: 'invoice status' },
      { enabled: false, outcome: 'omission after unrelated webhook', posted: 15_000, remainder: 0, observer: 'invoice status' },
      { enabled: false, outcome: 'unrelated cancellation', posted: 0, remainder: 0, observer: 'invoice status' },
      { enabled: true, outcome: 'omission after matching webhook', posted: 15_000, remainder: 30_000 },
      { enabled: false, outcome: 'omission after matching webhook', posted: 15_000, remainder: 30_000 },
      { enabled: true, outcome: 'omission after unrelated webhook', posted: 15_000, remainder: 0 },
      { enabled: false, outcome: 'omission after unrelated webhook', posted: 15_000, remainder: 0 },
      { enabled: true, outcome: 'omission after matching webhook', posted: 45_000, remainder: 0 },
      { enabled: false, outcome: 'omission after matching webhook', posted: 45_000, remainder: 0 },
    ].map((row) => ({ observer: 'active verification', ...row })))('T022 retains Checkout processing evidence from $observer through $outcome (flag $enabled, posted $posted cents)', async ({ enabled, outcome, posted, remainder, observer }) => {
      const { PaymentService } = await import('../../../../ee/server/src/lib/payments/PaymentService');
      const { tenant, invoiceId, service, autopay, attemptId, remoteConnectionId } = await recoveredCheckoutFixture();
      const { externalLinkId, link } = await seedCheckout(tenant, invoiceId);
      const { link_id: linkId, url } = await link();
      const intent = 'pi_active_processing';
      await link().update({ expires_at: new Date(Date.now() + 3_600_000) });
      const open = openCheckout(tenant, invoiceId, externalLinkId, 45_000, url);
      const checkout = { ...open.checkout!, metadata: {
        tenant_id: tenant, invoice_id: invoiceId, payment_link_id: linkId,
      } };
      directPayment.linkStatus.mockResolvedValue({
        ...open, paymentId: intent, status: 'processing',
        checkout: { ...checkout, status: 'complete', intentStatus: 'processing' },
      });
      if (observer === 'invoice status') {
        const status = await service.getInvoicePaymentStatus(invoiceId);
        expect(status).toMatchObject({ paymentId: intent, status: 'processing', amount: 45_000 });
        expect(status).not.toHaveProperty('checkout');
        expect(status).not.toHaveProperty('url');
      } else {
        expect(await service.getActivePaymentLink(invoiceId)).toBeNull();
      }
      expect.soft(await db('payment_webhook_events').where({ tenant, invoice_id: invoiceId, provider_type: 'stripe' })
        .whereJsonSupersetOf('event_data', { data: { object: {
          id: externalLinkId, payment_intent: intent, metadata: checkout.metadata,
        } } }).first()).toMatchObject({ processed: true });
      featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, enabled);

      const worker = await PaymentService.create(tenant);
      const expired: PaymentDetails = {
        ...open, status: 'cancelled', checkout: { ...checkout, status: 'expired', url: null },
      };
      directPayment.linkStatus.mockResolvedValue(expired);
      directPayment.reserveLink.mockRejectedValue(new Error('Competing Checkout creation'));
      expect.soft(await worker.getOrCreatePaymentLink(invoiceId)).toBeNull();
      expect.soft(await worker.getOrCreatePaymentLink(invoiceId)).toBeNull();
      const canceled = { ...expired, paymentId: intent, checkout: { ...expired.checkout!, intentStatus: 'canceled' } };
      if (outcome === 'unrelated cancellation') {
        directPayment.linkStatus.mockResolvedValue({ ...canceled, paymentId: 'pi_unrelated_canceled' });
        expect(await worker.getActivePaymentLink(invoiceId)).toBeNull();
      }
      await expect(autopay.executeAttempt(attemptId)).rejects.toThrow(/Checkout/);
      expect(directPayment.reserveLink).not.toHaveBeenCalled();
      expect(directPayment.createLink).not.toHaveBeenCalled();
      expect(directPayment.charge).not.toHaveBeenCalled();
      expect(await readRequests(remoteConnectionId)).toHaveLength(0);
      await expectCheckoutLedger(tenant, invoiceId, []);

      if (outcome === 'omitted' || outcome === 'unrelated cancellation') return;
      const omittedAfterPosting = outcome.startsWith('omission after');
      if (omittedAfterPosting) {
        directPayment.expireLink.mockRejectedValue(new Error('Stripe Checkout is already expired'));
        expect(await link()).toMatchObject({ status: 'expire_pending', external_link_id: externalLinkId });
        const postedIntent = outcome === 'omission after unrelated webhook' ? 'pi_unrelated_posting' : intent;
        expect(await worker.processWebhookEvent({
          eventId: 'evt_active_intent_paid', eventType: 'payment_intent.succeeded', provider: 'stripe',
          payload: {}, invoiceId, paymentIntentId: postedIntent, amount: posted, currency: 'USD', status: 'succeeded',
        })).toMatchObject({ success: true, paymentRecorded: true });
        await expectCheckoutLedger(tenant, invoiceId, [posted]);
        if (postedIntent !== intent) {
          await expect(worker.getOrCreatePaymentLink(invoiceId)).rejects.toThrow(/already expired/);
          await expect(autopay.executeAttempt(attemptId)).rejects.toThrow(/Checkout/);
          expect(await link()).toMatchObject({ status: 'expire_pending', external_link_id: externalLinkId });
          expect(directPayment.reserveLink).not.toHaveBeenCalled();
          expect(directPayment.charge).not.toHaveBeenCalled();
          expect(await readRequests(remoteConnectionId)).toHaveLength(0);
          return;
        }
      } else if (outcome === 'exact cancellation') {
        directPayment.expireLink.mockRejectedValue(new Error('Stripe Checkout is already expired'));
        directPayment.linkStatus.mockResolvedValue(canceled);
        expect(await worker.getActivePaymentLink(invoiceId)).toBeNull();
        expect(await link()).toMatchObject({ status: 'expired', metadata: { payment_intent: intent } });
      } else {
        reportPaidCheckout(tenant, invoiceId, externalLinkId, intent, posted || 45_000);
        expect(await worker.getOrCreatePaymentLink(invoiceId)).toBeNull();
        expect(await link()).toMatchObject({
          status: 'completed', external_link_id: externalLinkId, completed_at: expect.any(Date),
          metadata: { payment_intent: intent, expire_state: 'confirmed' },
        });
        await expect(autopay.executeAttempt(attemptId)).rejects.toThrow(/Checkout/);
        if (posted) await postCheckout(tenant, invoiceId, externalLinkId, intent, posted);
      }
      if (remainder) {
        const replacement = 'cs_active_processing_remainder';
        directPayment.reserveLink.mockResolvedValue({ id: replacement, status: 'open', url });
        directPayment.linkStatus.mockImplementation(async (sessionId) =>
          sessionId === replacement ? openCheckout(tenant, invoiceId, replacement, remainder, url) : expired,
        );
        expect(await worker.getOrCreatePaymentLink(invoiceId)).toMatchObject({ externalLinkId: replacement });
        expect(directPayment.reserveLink).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ line_items: [{ price_data: { unit_amount: remainder, currency: 'USD' } }] }),
          expect.any(String), false, expect.any(Function),
        );
      } else {
        expect(await worker.getOrCreatePaymentLink(invoiceId)).toBeNull();
        expect(directPayment.reserveLink).not.toHaveBeenCalled();
      }
      if (omittedAfterPosting) {
        expect(await link()).toMatchObject({
          status: 'completed', external_link_id: externalLinkId, completed_at: expect.any(Date),
          metadata: { payment_intent: intent, expire_state: 'confirmed' },
        });
      }
      expect(directPayment.charge).not.toHaveBeenCalled();
      expect(await readRequests(remoteConnectionId)).toHaveLength(0);
      await expectCheckoutLedger(tenant, invoiceId, posted ? [posted] : []);
    });

    it.each([
      { source: 'link', enabled: true, matching: false },
      { source: 'receipt', enabled: false, matching: false },
      { source: 'link', enabled: false, matching: true },
      { source: 'receipt', enabled: true, matching: true },
    ])('T022 verifies paid evidence from $source once (flag $enabled, matching $matching)', async ({ source, enabled, matching }) => {
      const { tenant, invoiceId, service, autopay, attemptId, remoteConnectionId } = await recoveredCheckoutFixture();
      const { externalLinkId, link } = await seedCheckout(tenant, invoiceId);
      const originalIntent = 'pi_original_checkout';
      await link().update({
        expires_at: new Date(Date.now() + 3_600_000),
        metadata: source === 'link' ? { payment_intent: originalIntent } : {},
      });
      const original = await link();
      const receipts = () => db('payment_webhook_events').where({ tenant, invoice_id: invoiceId });
      if (source === 'receipt') {
        await receipts().insert({
          tenant, invoice_id: invoiceId, provider_type: 'stripe', external_event_id: 'evt_original_checkout',
          event_type: 'checkout.session.completed', processed: true, processing_status: 'completed',
          event_data: { data: { object: {
            id: externalLinkId, status: 'complete', payment_status: 'unpaid', payment_intent: originalIntent,
            metadata: { tenant_id: tenant, invoice_id: invoiceId, payment_link_id: original.link_id },
          } } },
        });
      }
      const originalReceipts = await receipts();
      reportPaidCheckout(tenant, invoiceId, externalLinkId, matching ? originalIntent : 'pi_conflicting_checkout');
      const paid = await directPayment.linkStatus(externalLinkId);
      // The baseline retries immediately. Supply the paid response once so the regression cannot hang.
      directPayment.linkStatus.mockReset().mockResolvedValue(null).mockResolvedValueOnce(paid);
      featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, enabled);

      expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
      expect.soft(directPayment.linkStatus).toHaveBeenCalledExactlyOnceWith(externalLinkId);
      if (matching) {
        expect(await link()).toMatchObject({
          link_id: original.link_id, external_link_id: externalLinkId, status: 'completed',
          completed_at: expect.any(Date), metadata: { expire_state: 'confirmed', payment_intent: originalIntent },
        });
      } else {
        expect(await link()).toEqual(original);
      }
      for (const receipt of originalReceipts) {
        expect(await receipts().where({ event_id: receipt.event_id }).first()).toEqual(receipt);
      }
      await expect(autopay.executeAttempt(attemptId)).rejects.toThrow(/Checkout/);
      expect(directPayment.reserveLink).not.toHaveBeenCalled();
      expect(directPayment.createLink).not.toHaveBeenCalled();
      expect(directPayment.charge).not.toHaveBeenCalled();
      expect(await readRequests(remoteConnectionId)).toHaveLength(0);
      await expectCheckoutLedger(tenant, invoiceId, []);
      if (matching) {
        await postCheckout(tenant, invoiceId, externalLinkId, originalIntent);
        expect(await autopay.executeAttempt(attemptId)).toMatchObject({ status: 'cancelled', reason: 'invoice_settled' });
        expect(directPayment.charge).not.toHaveBeenCalled();
        await expectCheckoutLedger(tenant, invoiceId, [45_000]);
      }
    });

    it('T022 verifies delegated amount and pending version before reusing a recovered Checkout', async () => {
      const { tenant, invoiceId, service } = await recoveredCheckoutFixture();
      const { externalLinkId, link } = await seedCheckout(tenant, invoiceId);
      const url = 'https://checkout.stripe.com/t022';
      await db('invoice_payment_links').where({ tenant, external_link_id: externalLinkId })
        .update({ expires_at: new Date(Date.now() + 60 * 60 * 1000) });
      const delegation = () => db('algapay_invoice_delegations').where({ tenant, invoice_id: invoiceId });
      const recovered = { initial_credit_resolved: true };
      await delegation().update({
        state: 'open', remote_request_id: 'pr_t022_recovered', revision: 1,
        authority_expires_at: new Date(Date.now() + 60 * 60 * 1000),
        effective_amount_minor: 50_000, pending_amount_minor: null, coordination_state: recovered,
      });
      directPayment.linkStatus.mockResolvedValue(openCheckout(tenant, invoiceId, externalLinkId, 45_000, url));
      featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
      const get = () => service.getOrCreatePaymentLink(invoiceId, { verifyCollection: true });
      const active = () => service.getActivePaymentLink(invoiceId, { verifyCollection: true });

      expect(await get()).toBeNull();
      expect(await active()).toBeNull();
      await delegation().update({
        effective_amount_minor: 45_000, coordination_state: {
          ...recovered, pending_action: 'amend_pending', pending_local_change_version: 2,
        },
      });
      expect(await get()).toBeNull();
      expect(await active()).toBeNull();
      expect(await link()).toMatchObject({ status: 'active' });

      await delegation().update({ revision: 2, coordination_state: recovered });
      expect(await get()).toMatchObject({ externalLinkId, url });
      expect(await active()).toMatchObject({ external_link_id: externalLinkId, url });
      expect(directPayment.reserveLink).not.toHaveBeenCalled();
      expect(directPayment.expireLink).not.toHaveBeenCalled();
    });

    function pauseProvider() {
      let release!: () => void;
      let entered!: () => void;
      const ready = new Promise<void>((resolve) => { entered = resolve; });
      const blocked = new Promise<void>((resolve) => { release = resolve; });
      return { ready, release, wait: () => { entered(); return blocked; } };
    }

    it('T022 saves active processing evidence after a receipt write fails during concurrent expiration', async () => {
      const { tenant, invoiceId, service, autopay, attemptId } = await recoveredCheckoutFixture();
      const { externalLinkId, link } = await seedCheckout(tenant, invoiceId);
      const { link_id: linkId, url } = await link();
      const intent = 'pi_active_receipt_write_failure';
      await link().update({ expires_at: new Date(Date.now() + 3_600_000) });
      const open = openCheckout(tenant, invoiceId, externalLinkId, 45_000, url);
      directPayment.linkStatus.mockImplementationOnce(async () => {
        await db.transaction(async (trx) => {
          await trx('invoices').where({ tenant, invoice_id: invoiceId }).forUpdate().noWait().first();
        });
        expect(await db('payment_webhook_events').where({
          tenant, invoice_id: invoiceId, provider_type: 'stripe', processed: false,
        }).whereJsonSupersetOf('event_data', { data: { object: {
          id: externalLinkId, metadata: { tenant_id: tenant, invoice_id: invoiceId, payment_link_id: linkId },
        } } }).first()).toMatchObject({ processing_status: 'processing' });
        await link().update({ status: 'expire_pending', metadata: { expire_state: 'pending', stale_balance: true } });
        return {
          ...open, status: 'processing', paymentId: intent,
          checkout: { ...open.checkout!, status: 'complete', intentStatus: 'processing' },
        };
      });
      await db.raw(`
        CREATE FUNCTION fail_active_checkout_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'interrupted active Checkout receipt'; END; $$;
        CREATE TRIGGER fail_active_checkout_receipt AFTER UPDATE ON payment_webhook_events
        FOR EACH ROW WHEN (NEW.event_data #>> '{data,object,payment_intent}' = 'pi_active_receipt_write_failure')
        EXECUTE FUNCTION fail_active_checkout_receipt();
      `);
      try {
        await expect(service.getActivePaymentLink(invoiceId)).rejects.toThrow(/interrupted active Checkout receipt/);
      } finally {
        await db.raw('DROP FUNCTION fail_active_checkout_receipt() CASCADE');
      }
      expect(await link()).toMatchObject({
        status: 'expire_pending', external_link_id: externalLinkId,
        metadata: { expire_state: 'awaiting_checkout_outcome', payment_intent: intent, stale_balance: true },
      });
      featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
      directPayment.linkStatus.mockResolvedValue({
        ...open, status: 'cancelled', checkout: { ...open.checkout!, status: 'expired' },
      });
      await expect(autopay.executeAttempt(attemptId)).rejects.toThrow(/Checkout/);
      expect(directPayment.charge).not.toHaveBeenCalled();
      await expectCheckoutLedger(tenant, invoiceId, []);
    });

    it.each([true, false])('T022 refuses Checkout while confirmed payment awaits posting (flag %s)', async (enabled) => {
      const { tenant, invoiceId, service } = await recoveredCheckoutFixture();
      const { externalLinkId, link } = await seedCheckout(tenant, invoiceId, 'expire_pending');
      reportPaidCheckout(tenant, invoiceId, externalLinkId, 'pi_t022_posting_gap');
      featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, enabled);

      expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
      expect(directPayment.createLink).not.toHaveBeenCalled();
      expect(directPayment.reserveLink).not.toHaveBeenCalled();
      expect(await link()).toMatchObject({ status: 'completed', metadata: {
        expire_state: 'confirmed', payment_intent: 'pi_t022_posting_gap',
      } });
      await expectCheckoutLedger(tenant, invoiceId, []);
      const pendingPaymentId = randomUUID();
      await db('invoice_payments').insert({
        tenant, invoice_id: invoiceId, payment_id: pendingPaymentId, amount: 45_000,
        payment_method: 'stripe', reference_number: 'pi_t022_posting_gap', status: 'pending',
      });
      expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
      expect(await hasPendingDirectCheckout(db, tenant, invoiceId)).toBe(true);
      await db('invoice_payments').where({ tenant, payment_id: pendingPaymentId }).delete();
      await postCheckout(tenant, invoiceId, externalLinkId, 'pi_t022_posting_gap');
      expect(await hasPendingDirectCheckout(db, tenant, invoiceId)).toBe(false);
      expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
      await expectCheckoutLedger(tenant, invoiceId, [45_000]);
    });

    it('T022 backfills older successful Checkout and offers only the posted remainder', async () => {
      const { tenant, invoiceId, service } = await recoveredCheckoutFixture();
      const { externalLinkId, link } = await seedCheckout(tenant, invoiceId, 'completed');
      await db('invoice_payment_links').where({ tenant, external_link_id: externalLinkId })
        .update({ amount: 15_000, metadata: { expire_state: 'confirmed' } });
      reportPaidCheckout(tenant, invoiceId, externalLinkId, 'pi_t022_backfill', 15_000);
      const siblingTenant = await createTenant(db, 'T022 unrelated posting');
      const sibling = await seedDraftInvoice(siblingTenant);
      await db('invoice_payments').insert({
        tenant: siblingTenant, invoice_id: sibling.invoiceId, amount: 15_000, payment_date: new Date(),
        payment_method: 'stripe', reference_number: 'pi_t022_backfill',
      });
      featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
      expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
      expect(await link()).toMatchObject({ status: 'completed', metadata: {
        expire_state: 'confirmed', payment_intent: 'pi_t022_backfill',
      } });
      expect(directPayment.reserveLink).not.toHaveBeenCalled();

      await postCheckout(tenant, invoiceId, externalLinkId, 'pi_t022_backfill', 15_000);
      directPayment.reserveLink.mockResolvedValue({
        id: 'cs_t022_remainder', status: 'open', url: 'https://checkout.stripe.com/remainder',
      });
      directPayment.linkStatus.mockResolvedValue(openCheckout(tenant, invoiceId, 'cs_t022_remainder', 30_000, 'https://checkout.stripe.com/remainder'));
      expect(await service.getOrCreatePaymentLink(invoiceId)).toMatchObject({ externalLinkId: 'cs_t022_remainder' });
      expect(directPayment.reserveLink).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ line_items: [{ price_data: { unit_amount: 30_000, currency: 'USD' } }] }),
        expect.any(String), false, expect.any(Function),
      );
      await expectCheckoutLedger(tenant, invoiceId, [15_000]);
    });

    it('T022 refuses Checkout while recovered autopay owns submission', async () => {
      const { tenant, invoiceId, service, autopay, attemptId } = await recoveredCheckoutFixture();
      const gate = pauseProvider();
      directPayment.charge.mockImplementationOnce(async () => {
        await gate.wait();
        return { status: 'succeeded', paymentIntentId: 'pi_t022_claim_race' };
      });
      const execution = autopay.executeAttempt(attemptId);
      await Promise.race([gate.ready, execution.then(() => { throw new Error('Charge did not start'); })]);
      try {
        expect(await db('invoice_autopay_attempts').where({ tenant, attempt_id: attemptId }).first())
          .toMatchObject({ status: 'processing', amount: 45_000 });
        expect(await hasUnresolvedDirectCollection(db, tenant, invoiceId)).toBe(true);
        expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
        expect(directPayment.createLink).not.toHaveBeenCalled();
        expect(directPayment.reserveLink).not.toHaveBeenCalled();
      } finally {
        gate.release();
        await execution;
      }
      expect(await execution).toEqual({ status: 'succeeded' });
      await expectCheckoutLedger(tenant, invoiceId, [45_000]);
    });

    it('T022 excludes autopay and converges concurrent Checkout creation before link persistence', async () => {
      const { tenant, invoiceId, service, autopay, attemptId } = await recoveredCheckoutFixture();
      const gate = pauseProvider();
      const sessions = new Map<string, { id: string; url: string; status: 'open' }>();
      directPayment.reserveLink.mockImplementation(async (params, reservationId) => {
        expect(params.line_items[0].price_data.unit_amount).toBe(45_000);
        expect(params.metadata.psa_checkout_reservation).toBe(reservationId);
        if (sessions.has(reservationId)) return sessions.get(reservationId);
        const session = { id: 'cs_t022_reserved', status: 'open' as const, url: 'https://checkout.stripe.com/reserved' };
        sessions.set(reservationId, session);
        await gate.wait();
        return session;
      });
      directPayment.createLink.mockImplementationOnce(async () => {
        await gate.wait();
        return { externalLinkId: 'cs_legacy_new', paymentLinkId: 'cs_legacy_new', url: 'https://checkout.stripe.com/legacy', provider: 'stripe' };
      });
      directPayment.linkStatus.mockResolvedValue(openCheckout(tenant, invoiceId, 'cs_t022_reserved', 45_000, 'https://checkout.stripe.com/reserved'));
      const pending = service.getOrCreatePaymentLink(invoiceId);
      await Promise.race([gate.ready, pending.then(() => { throw new Error('Checkout did not start'); })]);
      try {
        const rows = db('invoice_payment_links').where({ tenant, invoice_id: invoiceId });
        expect.soft(await rows.clone().select('status')).not.toContainEqual({ status: 'active' });
        await expect(autopay.executeAttempt(attemptId)).rejects.toThrow(/Checkout/);
        expect(directPayment.charge).not.toHaveBeenCalled();
        expect(await rows.clone().first()).toMatchObject({ status: 'checkout_creating', amount: 45_000 });
        expect(await hasPendingDirectCheckout(db, tenant, invoiceId)).toBe(true);
        expect(await listUnresolvedStripeCheckoutLinks(db, tenant, invoiceId).first('link.link_id')).toBeDefined();
        // A replay can find the same provider session while the initial read
        // is live. Wait for its evidence before returning a collectible link.
        await expect(service.getOrCreatePaymentLink(invoiceId)).rejects.toThrow(/creation outcome is still uncertain/);
        expect(await rows.clone().first()).toMatchObject({ status: 'checkout_creating' });
        expect(sessions.size).toBe(1);
        expect(await rows.clone()).toHaveLength(1);
      } finally {
        gate.release();
        await pending;
      }
      expect(await pending).toMatchObject({ externalLinkId: 'cs_t022_reserved' });
      expect(await service.getOrCreatePaymentLink(invoiceId)).toMatchObject({ externalLinkId: 'cs_t022_reserved' });
      expect(sessions.size).toBe(1);
      await expectCheckoutLedger(tenant, invoiceId, []);
    });

    it.each([0, 15_000, 50_000])('T022 retains a page-one reservation payment after page two fails (posted %i)', async (paid) => {
      const tenant = await createTenant(db, 'T022 partial Checkout reservation lookup');
      const { connectionId, remoteConnectionId } = await connectTenant(tenant);
      const { invoiceId, creditId, clientId, profileId } = await seedCreditInvoice(tenant, { profile: true });
      await db.transaction((trx) => finalizeInvoiceWithKnex(invoiceId, trx, tenant, null));
      const unrelated = await seedDraftInvoice(tenant, { totalAmount: 1_000 });
      featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
      await finalizeInvoiceWithKnex(unrelated.invoiceId, db, tenant, null);
      featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, true);
      const { autopay, paymentMethodId } = await seedDirectEnrollment(tenant, clientId, profileId!);
      vi.stubEnv('EDITION', 'enterprise');
      vi.stubEnv('NEXT_PUBLIC_EDITION', 'enterprise');
      const { externalLinkId, link } = await seedCheckout(tenant, invoiceId, 'checkout_creating');
      const { link_id: linkId } = await link();
      const intent = 'pi_t022_page_one';
      const metadata = { tenant_id: tenant, invoice_id: invoiceId, payment_link_id: linkId, psa_checkout_reservation: linkId };
      const request = {
        customer: 'cus_t022_page_one', expires_at: Math.floor(Date.now() / 1000) - 1, mode: 'payment',
        metadata, line_items: [{ quantity: 1, price_data: { currency: 'usd', unit_amount: 50_000, product_data: { name: 'Invoice' } } }],
      };
      await link().update({
        external_link_id: `creating:${linkId}`, url: '', amount: 50_000,
        expires_at: new Date(request.expires_at * 1000), metadata: { request },
      });
      const { PaymentService } = await import('../../../../ee/server/src/lib/payments/PaymentService');
      const { StripePaymentProvider } = await import('../../../../ee/server/src/lib/payments/StripePaymentProvider');
      const adapter = new StripePaymentProvider(tenant);
      const create = vi.fn();
      const list = vi.fn().mockResolvedValue({ data: [], has_more: false });
      const session = {
        id: externalLinkId, customer: request.customer, mode: 'payment', status: 'complete', payment_status: 'unpaid',
        amount_total: 50_000, currency: 'usd', metadata, expires_at: request.expires_at,
        payment_intent: { id: intent, status: 'processing' },
      };
      list.mockResolvedValueOnce({ data: [session], has_more: true })
        .mockRejectedValueOnce(new Error('T022 lost second reservation page'));
      Object.assign(adapter, { stripe: {
        customers: { retrieve: vi.fn().mockResolvedValue({ id: request.customer }) },
        checkout: { sessions: { create, list } },
      } });
      directPayment.reserveLink.mockImplementation(adapter.submitReservedCheckout.bind(adapter));
      const omitted: PaymentDetails = {
        paymentId: externalLinkId, amount: 50_000, status: 'cancelled', currency: 'USD', createdAt: new Date(),
        checkout: { sessionId: externalLinkId, status: 'expired', paymentStatus: 'unpaid', metadata },
      };
      directPayment.linkStatus.mockResolvedValue(omitted);
      const worker = await PaymentService.create(tenant);
      await expect(worker.recoverExpiredCheckoutCreations(invoiceId)).rejects.toThrow('T022 lost second reservation page');
      expect(list).toHaveBeenLastCalledWith({ customer: request.customer, limit: 100, starting_after: externalLinkId });
      expect.soft(await db('payment_webhook_events').where({
        tenant, invoice_id: invoiceId, event_type: 'psa.checkout.credit_recovery_read', processed: true,
      })).toMatchObject([{
        event_data: { data: { object: {
          id: externalLinkId, payment_intent: intent, metadata: { payment_link_id: linkId },
        } } },
      }]);

      featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
      const restarted = await PaymentService.create(tenant);
      const attemptId = randomUUID();
      await db('invoice_autopay_attempts').insert({
        tenant, invoice_id: invoiceId, attempt_id: attemptId, billing_profile_id: profileId,
        payment_method_id: paymentMethodId, attempt_number: 1, status: 'scheduled',
        scheduled_for: new Date(), amount: 50_000, currency: 'USD', provider_type: 'stripe', idempotency_key: attemptId,
      });
      const allocations = () => db('credit_allocations').where({ tenant, invoice_id: invoiceId });
      const sync = async () => {
        host.clock.advance(60_001);
        await makeEngine().runTenantSync(tenant);
      };
      const expectHeld = async () => {
        expect(await db('algapay_command_outbox').where({ tenant }).first())
          .toMatchObject({ status: 'held_for_credit', payload: expect.not.objectContaining({ amount: expect.anything() }) });
        expect(await allocations()).toEqual([]);
        expect(await readRequests(remoteConnectionId)).toEqual([]);
        expect(await resolveInitialInvoiceEmailBalance(db, tenant, invoiceId)).toMatchObject({ held: true });
        expect(await restarted.getOrCreatePaymentLink(invoiceId)).toBeNull();
        expect(await autopay.prepareInvoiceAutopay(invoiceId)).toEqual({ status: 'skip', reason: 'not_direct_owner' });
        await expect(autopay.executeAttempt(attemptId)).rejects.toThrow(/credit resolution/);
        expect(create).not.toHaveBeenCalled();
        expect(directPayment.charge).not.toHaveBeenCalled();
      };
      const racingWorker = makeEngine();
      expect(await racingWorker.dispatchOutbox(tenant, connectionId)).toMatchObject({ claimed: 0 });
      await racingWorker.pollEvents(tenant, connectionId);
      expect(await db('algapay_attempt_reservations').where({ tenant })).toEqual([]);
      await expectHeld();
      for (let pass = 0; pass < 2; pass++) {
        await sync();
        await expectHeld();
      }
      const cancellation: PaymentDetails = {
        ...omitted, paymentId: intent, checkout: { ...omitted.checkout!, intentStatus: 'canceled' },
      };
      directPayment.linkStatus.mockResolvedValue({ ...cancellation, paymentId: 'pi_unrelated' });
      await postCheckout(tenant, unrelated.invoiceId, 'cs_unrelated', 'pi_unrelated', 1_000);
      await sync();
      await expectHeld();
      // Retire the competing direct mandate after verifying that its worker
      // cannot collect. This fixture exercises the subsequent AlgaPay release.
      await autopay.disenroll(profileId!, 'test complete', null);
      await db('invoice_autopay_attempts').where({ tenant, attempt_id: attemptId }).update({ status: 'cancelled' });
      if (paid) {
        directPayment.linkStatus.mockResolvedValue(omitted);
        await postCheckout(tenant, invoiceId, externalLinkId, intent, paid);
      } else {
        directPayment.linkStatus.mockResolvedValue(cancellation);
      }
      await sync();
      await sync();
      const collectible = Math.max(0, 45_000 - paid);
      expect(await readRequests(remoteConnectionId)).toEqual(collectible
        ? [expect.objectContaining({ amount: collectible, amount_remaining: collectible })] : []);
      expect((await allocations()).map(({ amount }) => Number(amount))).toEqual(collectible ? [5_000] : []);
      const credit = await db('credit_tracking').where({ tenant, credit_id: creditId }).first();
      expect(Number(credit.remaining_amount)).toBe(collectible ? 0 : 5_000);
      expect((await db('invoice_payments').where({ tenant, invoice_id: invoiceId }))
        .map(({ amount }) => Number(amount))).toEqual(paid ? [paid] : []);
      expect(create).not.toHaveBeenCalled();
      expect(directPayment.charge).not.toHaveBeenCalled();
    });

    it.each([
      { paid: 0, unrelated: 0 }, { paid: 15_000, unrelated: 0 }, { paid: 45_000, unrelated: 0 },
      { paid: 0, unrelated: 1_000 }, { paid: 15_000, unrelated: 0, partialSearch: true },
    ])('T022 journals the initial lost Checkout response (posted $paid, unrelated $unrelated, partial search $partialSearch)', async ({
      paid, unrelated, partialSearch,
    }) => {
      const { tenant, invoiceId, service, attemptId, remoteConnectionId } = await recoveredCheckoutFixture();
      const { AutopayService } = await import('../../../../ee/server/src/lib/payments/AutopayService');
      const { PaymentService } = await import('../../../../ee/server/src/lib/payments/PaymentService');
      const { StripePaymentProvider } = await import('../../../../ee/server/src/lib/payments/StripePaymentProvider');
      const links = () => db('invoice_payment_links').where({ tenant, invoice_id: invoiceId });
      const receipts = () => db('payment_webhook_events').where({
        tenant, invoice_id: invoiceId, event_type: 'psa.checkout.credit_recovery_read',
      });
      const sessionId = 'cs_initial_lost_response';
      const intent = 'pi_initial_lost_response';
      const customer = 'cus_t022_reserved_checkout';
      const create = vi.fn().mockRejectedValue(new Error('Synthetic lost create response'));
      const retrieveCustomer = vi.fn().mockResolvedValue({ id: customer });
      const list = vi.fn();
      const adapter = new StripePaymentProvider(tenant);
      Object.assign(adapter, { stripe: {
        customers: { retrieve: retrieveCustomer },
        checkout: { sessions: { create, list } },
      } });
      directPayment.reserveLink.mockImplementation(adapter.submitReservedCheckout.bind(adapter));
      list.mockImplementation(async ({ starting_after }) => {
        if (starting_after) throw new Error('T022 interrupted pre-expiry reservation search');
        const { metadata: { request }, link_id: linkId } = await links().first();
        return { has_more: Boolean(partialSearch), data: [{
          id: sessionId, customer, status: 'complete', payment_status: 'unpaid',
          payment_intent: { id: intent, status: 'processing' },
          amount_total: 45_000, currency: 'usd',
          metadata: { ...request.metadata, tenant_id: tenant, invoice_id: invoiceId, psa_checkout_reservation: linkId },
        }] };
      });
      await db.raw(`
        CREATE FUNCTION fail_t022_initial_claim() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'T022 interrupted initial Checkout claim write'; END; $$;
        CREATE TRIGGER fail_t022_initial_claim AFTER UPDATE OF metadata ON invoice_payment_links
        FOR EACH ROW WHEN (NEW.metadata->>'payment_intent' = 'pi_initial_lost_response')
        EXECUTE FUNCTION fail_t022_initial_claim();
      `);
      try {
        await expect(service.getOrCreatePaymentLink(invoiceId)).rejects.toThrow(partialSearch
          ? /interrupted pre-expiry reservation search/ : /interrupted initial Checkout claim write/);
      } finally {
        await db.raw('DROP FUNCTION fail_t022_initial_claim() CASCADE');
      }
      const claim = await links().first();
      const request = claim.metadata.request;
      expect(claim).toMatchObject({ status: 'checkout_creating' });
      expect(Number(claim.amount)).toBe(45_000);
      expect(create).toHaveBeenCalledExactlyOnceWith(request, { idempotencyKey: `invoice-checkout:${claim.link_id}` });
      expect(retrieveCustomer).toHaveBeenCalledExactlyOnceWith(customer);
      expect(list.mock.calls).toEqual(partialSearch
        ? [[{ customer, limit: 100 }], [{ customer, limit: 100, starting_after: sessionId }]]
        : [[{ customer, limit: 100 }]]);
      expect.soft(await receipts().where({ processed: true })).toMatchObject([{
        processed: true,
        event_data: { data: { object: { id: sessionId, payment_intent: intent, payment_status: 'unpaid' } } },
      }]);

      if (partialSearch) {
        list.mockResolvedValue({ has_more: false, data: [] });
        featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
        const restarted = await PaymentService.create(tenant);
        await expect(restarted.getOrCreatePaymentLink(invoiceId)).rejects.toThrow(/creation is still pending/);
        expect(directPayment.reserveLink).toHaveBeenLastCalledWith(request, claim.link_id, true, expect.any(Function));
        await expect((await AutopayService.create(tenant)).executeAttempt(attemptId)).rejects.toThrow(/Checkout/);
        expect(create).toHaveBeenCalledTimes(1);
        expect(directPayment.charge).not.toHaveBeenCalled();
      }
      const callsBeforeScheduledRecovery = partialSearch ? 2 : 1;
      // Make the unchanged provider reservation due for scheduled recovery.
      const closed = {
        sessionId, status: 'expired' as const, paymentStatus: 'unpaid' as const,
        metadata: { tenant_id: tenant, invoice_id: invoiceId, psa_checkout_reservation: claim.link_id },
      };
      list.mockResolvedValue({ has_more: false, data: partialSearch ? [] : [{
        id: sessionId, customer, status: 'expired', payment_status: 'unpaid',
        amount_total: 45_000, currency: 'usd', metadata: closed.metadata,
      }] });
      const omission: PaymentDetails = {
        paymentId: sessionId, amount: 45_000, status: 'cancelled', currency: 'USD',
        createdAt: host.clock.now(), checkout: closed,
      };
      directPayment.linkStatus.mockResolvedValue(omission);
      await links().update({ expires_at: new Date(0) });
      const worker = await PaymentService.create(tenant);
      const clock = vi.spyOn(Date, 'now').mockReturnValue(request.expires_at * 1000 + 1);
      try {
        await worker.recoverExpiredCheckoutCreations(invoiceId);
      } finally {
        clock.mockRestore();
      }
      expect(directPayment.reserveLink).toHaveBeenLastCalledWith(request, claim.link_id, true, expect.any(Function));

      const expectBlocked = async () => {
        const current = await links().first();
        expect(current).toMatchObject({
          link_id: claim.link_id, external_link_id: sessionId, status: expect.stringMatching(/^(expire_pending|completed)$/),
          metadata: { payment_intent: intent },
        });
        const freshService = await PaymentService.create(tenant);
        if (current.status === 'completed') {
          expect(await freshService.getOrCreatePaymentLink(invoiceId)).toBeNull();
        } else {
          await expect(freshService.getOrCreatePaymentLink(invoiceId)).rejects.toThrow(/Checkout/);
        }
        const freshAutopay = await AutopayService.create(tenant);
        await expect(freshAutopay.executeAttempt(attemptId)).rejects.toThrow(/Checkout/);
        expect(create).toHaveBeenCalledTimes(1);
        expect(directPayment.reserveLink).toHaveBeenCalledTimes(callsBeforeScheduledRecovery + 1);
        expect(directPayment.charge).not.toHaveBeenCalled();
        expect(directPayment.createLink).not.toHaveBeenCalled();
      };
      await expectBlocked();
      featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
      await expectBlocked();
      const cancellation: PaymentDetails = {
        ...omission, paymentId: intent, checkout: { ...closed, intentStatus: 'canceled' },
      };
      directPayment.linkStatus.mockResolvedValue({ ...cancellation, paymentId: 'pi_unrelated' });
      await expectBlocked();
      if (unrelated) {
        await postCheckout(tenant, invoiceId, 'cs_unrelated', 'pi_unrelated', unrelated);
        await expectBlocked();
      }
      await expectCheckoutLedger(tenant, invoiceId, unrelated ? [unrelated] : []);

      if (paid) {
        reportPaidCheckout(tenant, invoiceId, sessionId, intent);
        await worker.expireActiveLinksForInvoice(invoiceId, 'stale_balance');
        expect(await links().first()).toMatchObject({ status: 'completed' });
        await expectBlocked();
        await postCheckout(tenant, invoiceId, sessionId, intent, paid);
      } else {
        directPayment.linkStatus.mockResolvedValue(cancellation);
        await worker.expireActiveLinksForInvoice(invoiceId, 'stale_balance');
      }
      await worker.recoverExpiredCheckoutCreations(invoiceId);
      await worker.recoverExpiredCheckoutCreations(invoiceId);
      expect(await links().first()).toMatchObject({ status: paid ? 'completed' : 'expired' });
      await expectCheckoutLedger(tenant, invoiceId, paid || unrelated ? [paid || unrelated] : []);
      expect(await readRequests(remoteConnectionId)).toEqual([]);

      const remaining = 45_000 - paid - unrelated;
      if (remaining) {
        const replacement = 'cs_initial_lost_response_replacement';
        const url = 'https://checkout.stripe.com/t022-initial-remainder';
        directPayment.reserveLink.mockResolvedValueOnce({ id: replacement, status: 'open', url });
        directPayment.linkStatus.mockResolvedValue(openCheckout(tenant, invoiceId, replacement, remaining, url));
        expect(await worker.getOrCreatePaymentLink(invoiceId)).toMatchObject({ externalLinkId: replacement });
        expect(directPayment.reserveLink).toHaveBeenLastCalledWith(expect.objectContaining({
          line_items: [expect.objectContaining({ price_data: expect.objectContaining({ unit_amount: remaining }) })],
        }), expect.any(String), false, expect.any(Function));
        expect(await worker.getOrCreatePaymentLink(invoiceId)).toMatchObject({ externalLinkId: replacement });
      } else {
        expect(await worker.getOrCreatePaymentLink(invoiceId)).toBeNull();
      }
      expect(directPayment.reserveLink).toHaveBeenCalledTimes(callsBeforeScheduledRecovery + (remaining ? 2 : 1));
      expect(create).toHaveBeenCalledTimes(1);
      expect(directPayment.charge).not.toHaveBeenCalled();
    });

    it.each([0, 15_000, 45_000])('T022 protects interactive Checkout replay after a failed claim write (posted %s)', async (paid) => {
      const { tenant, invoiceId, service, autopay, attemptId, remoteConnectionId } = await recoveredCheckoutFixture();
      const { StripeCheckoutSessionNotObservedError } = await import('../../../../ee/server/src/lib/payments/StripePaymentProvider');
      const links = () => db('invoice_payment_links').where({ tenant, invoice_id: invoiceId });
      const receipts = () => db('payment_webhook_events').where({ tenant, invoice_id: invoiceId });
      const sessionId = 'cs_t022_interactive_replay';
      const intent = 'pi_t022_interactive_replay';

      directPayment.reserveLink.mockRejectedValueOnce(
        new StripeCheckoutSessionNotObservedError(new Error('Synthetic lost Checkout response')),
      );
      await expect(service.getOrCreatePaymentLink(invoiceId)).rejects.toThrow('Synthetic lost Checkout response');
      const claim = await links().first();
      const request = {
        ...claim.metadata.request, expires_at: 1,
        metadata: { ...claim.metadata.request.metadata, tenant_id: tenant, invoice_id: invoiceId },
      };
      await links().update({ expires_at: new Date(0), metadata: { request } });
      const omitted = {
        id: sessionId, status: 'expired', payment_status: 'unpaid', payment_intent: null,
        amount_total: 45_000, currency: 'usd', metadata: request.metadata,
      };
      directPayment.reserveLink.mockResolvedValue(omitted).mockImplementationOnce(async () => {
        expect(await receipts()).toMatchObject([{
          event_type: 'psa.checkout.credit_recovery_read', processed: false,
          event_data: { data: { object: { id: claim.external_link_id, metadata: { payment_link_id: claim.link_id } } } },
        }]);
        return { ...omitted, status: 'complete', payment_intent: intent };
      });
      await db.raw(`
        CREATE FUNCTION fail_t022_interactive_claim() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'T022 interrupted interactive claim write'; END; $$;
        CREATE TRIGGER fail_t022_interactive_claim AFTER UPDATE OF metadata ON invoice_payment_links
        FOR EACH ROW WHEN (NEW.metadata->>'payment_intent' = 'pi_t022_interactive_replay')
        EXECUTE FUNCTION fail_t022_interactive_claim();
      `);
      try {
        await expect(service.getOrCreatePaymentLink(invoiceId)).rejects.toThrow(/interrupted interactive claim write/);
      } finally {
        await db.raw('DROP FUNCTION fail_t022_interactive_claim() CASCADE');
      }
      expect(directPayment.reserveLink).toHaveBeenLastCalledWith(request, claim.link_id, false, expect.any(Function));
      expect(await links()).toMatchObject([{ status: 'checkout_creating', external_link_id: claim.external_link_id }]);
      expect(await receipts()).toMatchObject([{
        event_type: 'psa.checkout.credit_recovery_read', processed: true,
        event_data: { data: { object: { id: sessionId, payment_intent: intent, metadata: { payment_link_id: claim.link_id } } } },
      }]);

      featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
      const { PaymentService } = await import('../../../../ee/server/src/lib/payments/PaymentService');
      const worker = await PaymentService.create(tenant);
      const closed = {
        sessionId, status: 'expired' as const, paymentStatus: 'unpaid' as const, metadata: request.metadata,
      };
      const omission: PaymentDetails = {
        paymentId: sessionId, amount: 45_000, status: 'cancelled', currency: 'USD',
        createdAt: host.clock.now(), checkout: closed,
      };
      directPayment.linkStatus.mockResolvedValue(omission);
      await worker.recoverExpiredCheckoutCreations(invoiceId);
      expect(directPayment.reserveLink).toHaveBeenLastCalledWith(request, claim.link_id, true, expect.any(Function));
      const expectBlocked = async () => {
        await expect(worker.getOrCreatePaymentLink(invoiceId)).rejects.toThrow(/Checkout payment outcome is still uncertain/);
        await expect(autopay.executeAttempt(attemptId)).rejects.toThrow(/Checkout/);
        expect(await links()).toMatchObject([{
          link_id: claim.link_id, external_link_id: sessionId, status: 'expire_pending',
          metadata: { payment_intent: intent },
        }]);
        expect(directPayment.reserveLink).toHaveBeenCalledTimes(3);
        expect(directPayment.createLink).not.toHaveBeenCalled();
        expect(directPayment.charge).not.toHaveBeenCalled();
        expect(await readRequests(remoteConnectionId)).toHaveLength(0);
        await expectCheckoutLedger(tenant, invoiceId, []);
      };
      await expectBlocked();
      const cancellation: PaymentDetails = {
        ...omission, paymentId: intent, checkout: { ...closed, intentStatus: 'canceled' },
      };
      directPayment.linkStatus.mockResolvedValue({ ...cancellation, paymentId: 'pi_unrelated' });
      await expectBlocked();

      if (paid) {
        await postCheckout(tenant, invoiceId, sessionId, intent, paid);
        directPayment.linkStatus.mockResolvedValue(omission);
      } else {
        directPayment.linkStatus.mockResolvedValue(cancellation);
      }
      const balance = 45_000 - paid;
      if (balance) {
        const replacement = 'cs_t022_interactive_remainder';
        const url = 'https://checkout.stripe.com/interactive-remainder';
        directPayment.reserveLink.mockResolvedValueOnce({ id: replacement, status: 'open', url });
        directPayment.linkStatus.mockImplementation(async (id) => id === replacement
          ? openCheckout(tenant, invoiceId, replacement, balance, url)
          : paid ? omission : cancellation);
        expect(await worker.getOrCreatePaymentLink(invoiceId)).toMatchObject({ externalLinkId: replacement });
        expect(directPayment.reserveLink).toHaveBeenLastCalledWith(expect.objectContaining({
          line_items: [expect.objectContaining({ price_data: expect.objectContaining({ unit_amount: balance }) })],
        }), expect.any(String), false, expect.any(Function));
      } else {
        expect(await worker.getOrCreatePaymentLink(invoiceId)).toBeNull();
        expect(directPayment.reserveLink).toHaveBeenCalledTimes(3);
      }
      expect(await links().where({ link_id: claim.link_id }).first())
        .toMatchObject({ status: paid ? 'completed' : 'expired' });
      await expectCheckoutLedger(tenant, invoiceId, paid ? [paid] : []);
      expect(directPayment.charge).not.toHaveBeenCalled();
    });

    it.each(['exhaustive', 'incomplete'])('T022 distinguishes %s lookup after a failed initial submission', async (lookup) => {
      const { tenant, invoiceId, service, autopay, attemptId } = await recoveredCheckoutFixture();
      const { StripePaymentProvider } = await import('../../../../ee/server/src/lib/payments/StripePaymentProvider');
      const session = { id: 'cs_t022_replayed', status: 'open', url: 'https://checkout.stripe.com/replayed' };
      const create = vi.fn().mockRejectedValueOnce(new Error('Synthetic lost Checkout response')).mockResolvedValue(session);
      const list = vi.fn().mockResolvedValue({ data: [], has_more: lookup === 'incomplete' });
      const adapter = new StripePaymentProvider(tenant);
      Object.assign(adapter, { stripe: {
        customers: { retrieve: vi.fn(async (id: string) => ({ id })) },
        checkout: { sessions: { create, list, retrieve: vi.fn().mockResolvedValue(session) } },
      } });
      directPayment.reserveLink.mockImplementation(adapter.submitReservedCheckout.bind(adapter));
      directPayment.linkStatus.mockResolvedValue(openCheckout(tenant, invoiceId, session.id, 45_000, session.url));

      const links = () => db('invoice_payment_links').where({ tenant, invoice_id: invoiceId });
      const receipts = () => db('payment_webhook_events').where({ tenant, invoice_id: invoiceId });
      await expect(service.getOrCreatePaymentLink(invoiceId)).rejects.toThrow(
        lookup === 'exhaustive' ? 'Synthetic lost Checkout response' : 'Incomplete Stripe Checkout reservation lookup',
      );
      expect(await links()).toMatchObject([{ status: 'checkout_creating', amount: 45_000 }]);
      await expect(autopay.executeAttempt(attemptId)).rejects.toThrow(/Checkout/);
      if (lookup === 'exhaustive') {
        expect(await receipts()).toEqual([]);
        expect(await service.getOrCreatePaymentLink(invoiceId)).toMatchObject({ externalLinkId: session.id });
      } else {
        expect(await receipts()).toMatchObject([{ processing_status: 'processing', processed: false }]);
        await expect(service.getOrCreatePaymentLink(invoiceId)).rejects.toThrow(/creation outcome is still uncertain/);
        expect(await links()).toMatchObject([{ status: 'checkout_creating' }]);
      }
      expect(directPayment.reserveLink.mock.calls).toHaveLength(2);
      expect(directPayment.reserveLink.mock.calls[0].slice(0, 3))
        .toEqual(directPayment.reserveLink.mock.calls[1].slice(0, 3));
      expect(create.mock.calls[0]).toEqual(create.mock.calls[1]);
      expect(directPayment.charge).not.toHaveBeenCalled();
    });

    it.each([
      { path: 'webhook', enabled: true, posted: 0 },
      { path: 'webhook', enabled: false, posted: 15_000 },
      { path: 'webhook', enabled: false, posted: 50_000 },
      { path: 'lost response', enabled: false, posted: 0 },
      { path: 'lost response', enabled: true, posted: 15_000 },
      { path: 'lost response', enabled: true, posted: 45_000 },
      { path: 'lost gross response', enabled: true, posted: 0 },
      { path: 'lost gross response', enabled: false, posted: 15_000 },
      { path: 'lost gross response', enabled: false, posted: 50_000 },
      { path: 'webhook', enabled: false, posted: 0 },
      { path: 'provider expiration', enabled: true, posted: 0 },
    ])('T022 blocks competing collection for an expired processing Checkout ($path, flag $enabled, posted $posted)', async ({ path, enabled, posted }) => {
      const { PaymentService } = await import('../../../../ee/server/src/lib/payments/PaymentService');
      const fromWebhook = path === 'webhook';
      const fromExpiration = path === 'provider expiration';
      const hasSession = fromWebhook || fromExpiration;
      const held = path !== 'lost response';
      const fixture = held ? await seedHeldDirectInvoice() : await recoveredCheckoutFixture();
      vi.stubEnv('EDITION', 'enterprise');
      vi.stubEnv('NEXT_PUBLIC_EDITION', 'enterprise');
      const { tenant, invoiceId, autopay, remoteConnectionId } = fixture;
      const service = await PaymentService.create(tenant);
      const engine = makeEngine();
      const syncDueCredit = async () => {
        host.clock.advance(60_001);
        await engine.runTenantSync(tenant);
      };
      const links = () => db('invoice_payment_links').where({ tenant, invoice_id: invoiceId });
      const amount = held ? 50_000 : 45_000;
      const sessionId = 'cs_t022_expired_processing';
      const intentId = 'pi_t022_expired_processing';
      if (held) {
        const link = await seedCheckout(tenant, invoiceId, hasSession ? 'active' : 'creating');
        if (hasSession) {
          await links().update({ external_link_id: sessionId, amount });
        } else {
          const { link_id: linkId } = await link.link();
          await links().update({
            external_link_id: `creating:${linkId}`, amount, expires_at: new Date(0),
            metadata: { request: { expires_at: 1, metadata: { psa_checkout_reservation: linkId } } },
          });
        }
      } else {
        directPayment.reserveLink.mockRejectedValueOnce(new Error('Synthetic lost Checkout response'));
        await expect(service.getOrCreatePaymentLink(invoiceId)).rejects.toThrow('Synthetic lost Checkout response');
        await links().update({ expires_at: new Date(0) });
      }
      const row = await links().first();
      const session = {
        id: sessionId, status: 'expired' as const, payment_status: 'unpaid' as const,
        payment_intent: intentId, amount_total: amount, currency: 'usd',
        metadata: { tenant_id: tenant, invoice_id: invoiceId, payment_link_id: row.link_id },
      };
      const expiration = {
        eventId: 'evt_t022_expired_processing', eventType: 'checkout.session.expired',
        provider: 'stripe' as const, payload: { data: { object: session } },
        invoiceId, externalLinkId: sessionId, paymentIntentId: intentId, amount, currency: 'USD', status: 'cancelled' as const,
      };
      const eventRows = () => db('payment_webhook_events').where({ tenant, external_event_id: expiration.eventId });
      const providerEvidence = {
        ...openCheckout(tenant, invoiceId, sessionId, amount, ''),
        paymentId: intentId, status: 'processing' as const,
        checkout: {
          sessionId, url: null, status: 'expired' as const, paymentStatus: 'unpaid' as const,
          metadata: session.metadata, intentStatus: 'processing',
        },
      };
      featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, enabled);
      let acquiredInvoiceLock = false;
      directPayment.linkStatus.mockImplementation(async () => {
        // A separate transaction can acquire the invoice lock during provider I/O.
        await db.transaction(async (trx) => {
          await trx('invoices').where({ tenant, invoice_id: invoiceId }).forUpdate().noWait().first();
        });
        acquiredInvoiceLock = true;
        return providerEvidence;
      });
      if (fromWebhook) {
        expect(await service.processWebhookEvent(expiration)).toMatchObject({ success: false, retryDelivery: true });
        expect(await eventRows().first()).toMatchObject({ processed: false, processing_status: 'failed' });
        if (enabled) {
          featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
          expect(await service.processWebhookEvent(expiration)).toMatchObject({ success: false, retryDelivery: true });
          expect(await eventRows()).toHaveLength(1);
        }
      } else if (fromExpiration) {
        directPayment.expireLink.mockResolvedValueOnce({ paymentIntentId: intentId });
        expect(await service.expireStaleLinksForBalance(invoiceId, 45_000)).toEqual({ retired: 0, pending: 1 });
        featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
        expect(await service.expireActiveLinksForInvoice(invoiceId)).toEqual({ retired: 0, pending: 0 });
        expect(await links().first()).toMatchObject({ status: 'expire_pending', metadata: {
          expire_state: 'awaiting_checkout_outcome', payment_intent: intentId,
        } });
        expect(directPayment.expireLink).toHaveBeenCalledExactlyOnceWith(sessionId, { requirePaymentVerification: true });
      } else {
        directPayment.reserveLink.mockResolvedValueOnce(session);
        if (held) await syncDueCredit();
        else await service.recoverExpiredCheckoutCreations(invoiceId);
      }
      expect.soft(await links().first()).toMatchObject({
        external_link_id: sessionId, status: 'expire_pending', metadata: { payment_intent: intentId },
      });
      expect.soft(directPayment.linkStatus).toHaveBeenCalledWith(sessionId);

      const attempts = () => db('invoice_autopay_attempts').where({ tenant, invoice_id: invoiceId });
      const attemptId = held ? randomUUID() : (await attempts().first('attempt_id')).attempt_id;
      if (held) {
        await attempts().insert({
          tenant, invoice_id: invoiceId, attempt_id: attemptId, billing_profile_id: fixture.profileId,
          payment_method_id: fixture.paymentMethodId, attempt_number: 1, status: 'scheduled',
          scheduled_for: new Date(), amount, currency: 'USD', provider_type: 'stripe', idempotency_key: attemptId,
        });
      }
      const assertBlocked = async () => {
        if (held) {
          await syncDueCredit();
          expect.soft(await db('algapay_command_outbox').where({ tenant }).first()).toMatchObject({ status: 'held_for_credit' });
          expect.soft(await db('credit_allocations').where({ tenant, invoice_id: invoiceId })).toHaveLength(0);
          expect.soft(await autopay.prepareInvoiceAutopay(invoiceId)).toEqual({ status: 'skip', reason: 'not_direct_owner' });
          await expect.soft(autopay.executeAttempt(attemptId)).rejects.toThrow(/credit resolution/);
        } else {
          await expect.soft(autopay.executeAttempt(attemptId)).rejects.toThrow(/Checkout/);
        }
        const checkout = await service.getOrCreatePaymentLink(invoiceId).catch((error: Error) => {
          expect(error.message).toMatch(/Checkout/);
          return null;
        });
        expect.soft(checkout).toBeNull();
        expect.soft(directPayment.charge).not.toHaveBeenCalled();
        expect.soft(directPayment.createLink).not.toHaveBeenCalled();
        expect.soft(directPayment.reserveLink).toHaveBeenCalledTimes(hasSession ? 0 : held ? 1 : 2);
        expect.soft(await readRequests(remoteConnectionId)).toHaveLength(0);
      };
      acquiredInvoiceLock = false;
      directPayment.linkStatus.mockClear();
      await assertBlocked();
      expect.soft(directPayment.linkStatus).toHaveBeenCalledWith(sessionId);
      expect.soft(acquiredInvoiceLock).toBe(true);
      directPayment.linkStatus.mockReset().mockRejectedValue(new Error('Synthetic Stripe lookup failure'));
      if (fromWebhook || !held) {
        expect(await service.processWebhookEvent(expiration)).toMatchObject({ success: false, retryDelivery: true });
      }
      await assertBlocked();
      expect.soft(directPayment.linkStatus).toHaveBeenCalledWith(sessionId);
      expect.soft(await links().first()).toMatchObject({ status: 'expire_pending' });

      if (posted) {
        directPayment.linkStatus.mockResolvedValue({
          ...providerEvidence, status: 'succeeded',
          checkout: { ...providerEvidence.checkout, status: 'complete', paymentStatus: 'paid', intentStatus: 'succeeded' },
        });
        if (held) {
          directPayment.linkStatus.mockClear();
          await syncDueCredit();
          expect.soft(directPayment.linkStatus).toHaveBeenCalledExactlyOnceWith(sessionId);
        } else {
          await service.processWebhookEvent(expiration);
          await service.expireActiveLinksForInvoice(invoiceId, 'stale_balance');
        }
        expect(await links().first()).toMatchObject({ status: 'completed', metadata: { payment_intent: intentId } });
        await assertBlocked();
        await postCheckout(tenant, invoiceId, sessionId, intentId, posted);
      } else {
        if (fromWebhook) {
          const other = await seedCheckout(tenant, invoiceId);
          const { link_id: otherLinkId } = await other.link();
          expect(await service.processWebhookEvent({
            ...expiration, eventId: 'evt_t022_other_expiration', externalLinkId: other.externalLinkId,
            paymentIntentId: undefined,
            payload: { data: { object: {
              ...session, id: other.externalLinkId, payment_intent: null,
              metadata: { ...session.metadata, payment_link_id: otherLinkId },
            } } },
          })).toMatchObject({ success: true });
          expect(await other.link()).toMatchObject({ status: 'expired' });
          expect(await links().where({ external_link_id: sessionId }).first()).toMatchObject({
            status: 'expire_pending', metadata: { payment_intent: intentId },
          });
          expect(await service.processWebhookEvent(expiration)).toMatchObject({ success: false, retryDelivery: true });
          const cancelledEvidence = {
            ...providerEvidence, status: 'cancelled' as const,
            checkout: { ...providerEvidence.checkout, intentStatus: 'canceled' },
          };
          for (const evidence of [
            { ...cancelledEvidence, checkout: { ...cancelledEvidence.checkout, sessionId: other.externalLinkId } },
            { ...cancelledEvidence, checkout: {
              ...cancelledEvidence.checkout, metadata: { ...session.metadata, tenant_id: randomUUID() },
            } },
            { ...cancelledEvidence, paymentId: 'pi_other' },
          ]) {
            directPayment.linkStatus.mockResolvedValue(evidence);
            expect(await service.processWebhookEvent(expiration)).toMatchObject({ success: false, retryDelivery: true });
          }
        }
        directPayment.linkStatus.mockResolvedValue({
          ...providerEvidence, status: 'cancelled', paymentId: 'pi_other',
          checkout: { ...providerEvidence.checkout, intentStatus: 'canceled' },
        });
        if (!held) await service.processWebhookEvent(expiration);
        await assertBlocked();
        directPayment.linkStatus.mockResolvedValue({
          ...providerEvidence, status: 'cancelled',
          checkout: { ...providerEvidence.checkout, intentStatus: 'canceled' },
        });
        if (held) {
          directPayment.linkStatus.mockClear();
          await syncDueCredit();
          expect.soft(directPayment.linkStatus).toHaveBeenCalledExactlyOnceWith(sessionId);
        } else {
          await service.processWebhookEvent(expiration);
          await service.expireActiveLinksForInvoice(invoiceId, 'stale_balance');
        }
        expect(await links().where({ external_link_id: sessionId }).first()).toMatchObject({ status: 'expired' });
      }
      if (fromWebhook || !held) {
        expect(await service.processWebhookEvent(expiration)).toMatchObject({ success: true, paymentRecorded: false });
        expect(await service.processWebhookEvent(expiration)).toMatchObject({ success: true, paymentRecorded: false });
        expect(await eventRows()).toMatchObject([{ processed: true, processing_status: 'completed' }]);
      }
      host.clock.advance(120_000);
      await engine.runTenantSync(tenant);
      const balance = Math.max(0, 45_000 - posted);
      if (balance) {
        const url = 'https://checkout.stripe.com/t022-remainder';
        const replacement = 'cs_t022_verified_remainder';
        directPayment.reserveLink.mockResolvedValueOnce({ id: replacement, status: 'open', url });
        directPayment.linkStatus.mockResolvedValue(openCheckout(tenant, invoiceId, replacement, balance, url));
        expect(await service.getOrCreatePaymentLink(invoiceId)).toMatchObject({ externalLinkId: replacement });
        expect(directPayment.reserveLink).toHaveBeenLastCalledWith(expect.objectContaining({
          line_items: [expect.objectContaining({ price_data: expect.objectContaining({ unit_amount: balance }) })],
        }), expect.any(String), false, expect.any(Function));
        await service.processWebhookEvent({ ...expiration, eventId: 'evt_t022_delayed_expiration' });
        expect(await links().where({ external_link_id: replacement }).first()).toMatchObject({ status: 'active' });
      } else {
        expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
      }
      if (posted === 50_000) {
        expect(await db('credit_allocations').where({ tenant, invoice_id: invoiceId })).toHaveLength(0);
        expect(await db('invoice_payments').where({ tenant, invoice_id: invoiceId })).toMatchObject([{ amount: '50000' }]);
      } else {
        await expectCheckoutLedger(tenant, invoiceId, posted ? [posted] : []);
      }
      expect(directPayment.charge).not.toHaveBeenCalled();
      expect(await readRequests(remoteConnectionId)).toHaveLength(0);
    });

    it('T022 recovers an expired creation after verifying the provider created no session', async () => {
      const { tenant, invoiceId, service, autopay, attemptId } = await recoveredCheckoutFixture();
      directPayment.reserveLink.mockRejectedValueOnce(new Error('Synthetic Checkout request failure'));
      await expect(service.getOrCreatePaymentLink(invoiceId)).rejects.toThrow('Synthetic Checkout request failure');
      const rows = db('invoice_payment_links').where({ tenant, invoice_id: invoiceId, status: 'checkout_creating' });
      const original = await rows.clone().first();
      await rows.clone().update({ expires_at: new Date(0) });
      directPayment.reserveLink.mockResolvedValue(null);
      // Aging the database row alone cannot make the original Stripe request expire.
      await expect(autopay.executeAttempt(attemptId)).rejects.toThrow(/creation outcome is still uncertain/);
      expect(await rows.clone().first()).toMatchObject({ link_id: original.link_id, status: 'checkout_creating' });
      expect(directPayment.charge).not.toHaveBeenCalled();

      const clock = vi.spyOn(Date, 'now').mockReturnValue(original.metadata.request.expires_at * 1000 + 1);
      try {
        expect(await autopay.executeAttempt(attemptId)).toEqual({ status: 'succeeded' });
      } finally {
        clock.mockRestore();
      }
      expect(directPayment.reserveLink).toHaveBeenLastCalledWith(original.metadata.request, original.link_id, true, expect.any(Function));
      expect(await db('invoice_payment_links').where({ tenant, link_id: original.link_id }).first())
        .toMatchObject({ status: 'expired' });
      expect(directPayment.charge).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ amount: 45_000 }));
      await expectCheckoutLedger(tenant, invoiceId, [45_000]);
    });

    it.each([
      [true, null], [false, null], [true, 'pi_t022_synthetic'], [false, 'pi_t022_synthetic'],
    ])('ordinary direct Stripe settles a recent processing attempt (flag %s, intent %s)', async (enabled, knownIntent) => {
      featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, enabled);
      vi.stubEnv('EDITION', 'enterprise');
      vi.stubEnv('NEXT_PUBLIC_EDITION', 'enterprise');
      const tenant = await createTenant(db, 'Ordinary direct replay');
      const { invoiceId, clientId, profileId } = await seedCreditInvoice(tenant, { profile: true, credit: 0 });
      const { autopay } = await seedDirectEnrollment(tenant, clientId, profileId!);
      await db('invoices').where({ tenant, invoice_id: invoiceId }).update({ status: 'sent', finalized_at: db.fn.now() });
      const prepared = await autopay.prepareInvoiceAutopay(invoiceId);
      if (!('attemptId' in prepared)) throw new Error(prepared.reason);
      const { attemptId } = prepared;
      await db('invoice_autopay_attempts').where({ tenant, attempt_id: attemptId })
        .update({ status: 'processing', payment_intent_id: knownIntent, updated_at: db.fn.now() });

      if (enabled) {
        expect(await autopay.executeAttempt(attemptId)).toMatchObject({ status: 'processing' });
        directPayment.retrieveIntent.mockResolvedValueOnce({
          id: 'pi_t022_synthetic', status: 'succeeded', amount_received: 50_000,
        });
        expect(await autopay.reconcileAttempt(attemptId)).toEqual({ status: 'succeeded' });
        expect(directPayment.charge).not.toHaveBeenCalled();
      } else {
        expect(await autopay.executeAttempt(attemptId)).toEqual({ status: 'succeeded' });
        expect(directPayment.charge).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ attemptId, amount: 50_000 }));
      }
      expect(await db('invoice_payments').where({ tenant, invoice_id: invoiceId }).first())
        .toMatchObject({ reference_number: 'pi_t022_synthetic', amount: '50000' });
    });

    it.each([true, false])('ordinary Checkout completion uses the applicable settlement path (flag %s)', async (enabled) => {
      featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, enabled);
      const tenant = await createTenant(db, 'Ordinary direct Checkout links');
      const { invoiceId } = await seedCreditInvoice(tenant, { credit: 0 });
      await db('invoices').where({ tenant, invoice_id: invoiceId }).update({ status: 'sent', finalized_at: db.fn.now() });
      const older = await seedCheckout(tenant, invoiceId);
      const sibling = await seedCheckout(tenant, invoiceId);
      await db('invoice_payment_links').where({ tenant, external_link_id: sibling.externalLinkId }).update({ amount: 35_000 });

      await postCheckout(tenant, invoiceId, older.externalLinkId, 'pi_legacy_partial', 15_000);
      expect(await older.link()).toMatchObject({ status: 'completed' });
      expect(await sibling.link()).toMatchObject({ status: enabled ? 'active' : 'completed' });
    });

    describe('flag-off ordinary invoices keep their collection behaviour', () => {
      // Runtime paths keep the worker out of the server project's build graph.
      const workerFile = (file: string) => fileURLToPath(new URL(
        `../../../../ee/temporal-workflows/src/${file}`, import.meta.url));
      const loadActivities = () => import(workerFile('activities/autopay-activities.ts'));

      // Each case unsets the edition itself when that is what it exercises.
      beforeEach(() => {
        vi.stubEnv('EDITION', 'enterprise');
        vi.stubEnv('NEXT_PUBLIC_EDITION', 'enterprise');
      });

      async function withWorker(run: (
        activities: any, client: import('@temporalio/client').Client,
      ) => Promise<void>) {
        const { TestWorkflowEnvironment } = await import('@temporalio/testing');
        const { Worker } = await import('@temporalio/worker');
        const env = await TestWorkflowEnvironment.createTimeSkipping();
        temporalTest.client = env.client;
        try {
          const activities = await loadActivities();
          const worker = await Worker.create({
            connection: env.nativeConnection, taskQueue: 'tenant-workflows',
            workflowsPath: workerFile('workflows/invoice-autopay-workflow.ts'), activities,
          });
          await worker.runUntil(() => run(activities, env.client));
        } finally {
          temporalTest.client = undefined;
          await env.teardown();
        }
      }

      async function seedOrdinaryInvoice() {
        featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
        const tenant = await createTenant(db, 'Ordinary flag-off collection');
        const clientId = await createClient(db, tenant, 'Ordinary client');
        const profileId = await seedBillingProfile(tenant, clientId);
        const enrollment = await seedDirectEnrollment(tenant, clientId, profileId);
        const { invoiceId } = await seedDraftInvoice(tenant, { clientId, billingProfileId: profileId, totalAmount: 50_000 });
        await finalizeInvoiceWithKnex(invoiceId, db, tenant, null, {
          skipAutoApply: true, finalizedAt: new Date().toISOString(),
        });
        const attempts = () => db('invoice_autopay_attempts').where({ tenant, invoice_id: invoiceId });
        const payments = () => db('invoice_payments').where({ tenant, invoice_id: invoiceId });
        return { tenant, clientId, profileId, invoiceId, attempts, payments, ...enrollment };
      }

      async function seedAttempt(status: 'scheduled' | 'processing' | 'succeeded' = 'scheduled') {
        const fixture = await seedOrdinaryInvoice();
        const prepared = await fixture.autopay.prepareInvoiceAutopay(fixture.invoiceId);
        if (!('attemptId' in prepared)) throw new Error(prepared.reason);
        const { attemptId } = prepared;
        const attempt = () => fixture.attempts().where({ attempt_id: attemptId });
        if (status !== 'scheduled') await attempt().update({ status, updated_at: db.fn.now() });
        return { ...fixture, attemptId, attempt };
      }

      const unsetEdition = () => {
        vi.stubEnv('EDITION', undefined);
        vi.stubEnv('NEXT_PUBLIC_EDITION', undefined);
        expect([process.env.EDITION, process.env.NEXT_PUBLIC_EDITION]).toEqual([undefined, undefined]);
      };

      const chargeSucceeds = () => directPayment.charge.mockImplementation(async (input) => ({
        status: 'succeeded', paymentIntentId: `pi_${input.attemptId}`,
      }));

      it('lists, starts, prepares and charges once through the real workflow with no edition set', async () => {
        const { tenant, invoiceId, attempts, payments } = await seedOrdinaryInvoice();
        chargeSucceeds();
        unsetEdition();
        expect(await resolveInvoiceCollectionOwner({ tenantId: tenant, invoiceId, purpose: 'autopay', knex: db }))
          .toEqual({ owner: 'none', reason: 'direct-assumed' });
        await withWorker(async (activities, client) => {
          const work = (await activities.listAutopayReconcileWork()).filter((item: any) => item.tenantId === tenant);
          expect(work).toEqual([{ tenantId: tenant, invoiceId, hasOpenAttempt: false }]);
          await activities.startInvoiceAutopayWorkflow(work[0]);
          await client.workflow.getHandle(`invoice-autopay:${tenant}:${invoiceId}`).result();
        });
        expect(directPayment.charge).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ amount: 50_000 }));
        expect(await attempts()).toEqual([expect.objectContaining({ status: 'succeeded' })]);
        expect((await payments()).map((row) => Number(row.amount))).toEqual([50_000]);
      });

      it.each(['a failed ownership lookup', 'an active credit hold'])('blocks autopay with no edition set on %s', async (block) => {
        const held = block === 'an active credit hold';
        const fixture = held ? await seedHeldDirectInvoice() : await seedOrdinaryInvoice();
        const { tenant, invoiceId } = fixture;
        featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
        chargeSucceeds();
        unsetEdition();
        const start = vi.fn();
        ownershipFault.enabled = !held;
        temporalTest.client = { workflow: { start, getHandle: () => ({
          describe: async () => { throw Object.assign(new Error('missing'), { name: 'WorkflowNotFoundError' }); },
        }) } };
        try {
          const activities = await loadActivities();
          expect((await activities.listAutopayReconcileWork()).filter((item: any) => item.tenantId === tenant)).toEqual([]);
          await activities.startInvoiceAutopayWorkflow({ tenantId: tenant, invoiceId });
          const prepare = activities.prepareInvoiceAutopay({ tenantId: tenant, invoiceId });
          if (held) await expect(prepare).resolves.toEqual({ status: 'skip', reason: 'not_direct_owner' });
          else await expect(prepare).rejects.toThrow(/collection ownership/);
          expect(start).not.toHaveBeenCalled();
          expect(directPayment.charge).not.toHaveBeenCalled();
          expect(await db('invoice_autopay_attempts').where({ tenant })).toEqual([]);
        } finally {
          ownershipFault.enabled = false;
          temporalTest.client = undefined;
        }
      });

      /** The real Stripe lookup over a search that returns every match in order. */
      async function searchReturns(matches: Array<Record<string, unknown>>) {
        const { StripePaymentProvider } = await vi.importActual<
          typeof import('../../../../ee/server/src/lib/payments/StripePaymentProvider')
        >('../../../../ee/server/src/lib/payments/StripePaymentProvider');
        const stripe = { paymentIntents: { search: async ({ limit }: { limit: number }) => ({
          data: matches.slice(0, limit), has_more: matches.length > limit,
        }) } };
        directPayment.retrieveIntent.mockImplementation((...args: unknown[]) =>
          StripePaymentProvider.prototype.retrieveAttemptPaymentIntent.apply(
            { getStripe: async () => stripe } as any, args as any));
      }
      const twoMatches = () => searchReturns([
        { id: 'pi_first', status: 'succeeded', amount: 50_000, amount_received: 50_000 },
        { id: 'pi_second', status: 'canceled', amount: 50_000, amount_received: 0 },
      ]);

      it.each(['a lost charge response', 'a debit past the 72-hour check'])(
        'settles on the first of several matching intents after %s', async (scenario) => {
          const aged = scenario === 'a debit past the 72-hour check';
          const { tenant, invoiceId, attempt, attempts, payments, attemptId } = await seedAttempt();
          if (aged) {
            await attempt().update({ status: 'processing', updated_at: db.raw("now() - interval '73 hours'") });
          }
          directPayment.charge.mockRejectedValue(new Error('Stripe response lost'));
          await twoMatches();
          vi.mocked(publishWorkflowEvent).mockClear();
          await withWorker(async (activities, client) => {
            await activities.startInvoiceAutopayWorkflow({ tenantId: tenant, invoiceId });
            await client.workflow.getHandle(`invoice-autopay:${tenant}:${invoiceId}`).result();
          });
          expect(publishWorkflowEvent).not.toHaveBeenCalledWith(expect.objectContaining({ eventType: 'PAYMENT_FAILED' }));
          expect(directPayment.charge).toHaveBeenCalledTimes(aged ? 0 : 1);
          expect(await attempts()).toEqual([expect.objectContaining({
            attempt_id: attemptId, status: 'succeeded', payment_intent_id: 'pi_first',
          })]);
          expect((await payments()).map((row) => Number(row.amount))).toEqual([50_000]);
        }, 120_000);

      it('keeps a recovered attempt with several matching intents held', async () => {
        const { tenant, invoiceId, attempt, payments, attemptId } = await seedAttempt('processing');
        await attempt().update({ submission_pending: false });
        await twoMatches();
        const activities = await loadActivities();
        await expect(activities.reconcileAutopayAttempt({ tenantId: tenant, invoiceId, attemptId, noIntentFound: true }))
          .resolves.toMatchObject({ status: 'unresolved' });
        expect(await attempt().first()).toMatchObject({ status: 'processing' });
        expect(await payments()).toEqual([]);
      });

      it('charges despite an unreconciled refund record', async () => {
        const { tenant, invoiceId, autopay, attemptId } = await seedAttempt();
        await db('payment_webhook_events').insert({
          tenant, invoice_id: invoiceId, provider_type: 'stripe', external_event_id: 'evt_unreconciled_refund',
          event_type: 'charge.refunded', processed: false,
          event_data: { id: 'evt_unreconciled_refund', type: 'charge.refunded',
            data: { object: { object: 'charge', payment_intent: 'pi_unrelated', metadata: { invoice_id: invoiceId } } } },
          processing_error: 'stripe_refund_reconciliation_required',
        });
        chargeSucceeds();
        await expect(autopay.executeAttempt(attemptId)).resolves.toEqual({ status: 'succeeded' });
      });

      it('leaves an attempt processing when charge setup fails', async () => {
        const { autopay, attemptId, attempt } = await seedAttempt();
        directPayment.prepareCharge.mockRejectedValue(new Error('Stripe key unavailable'));
        await expect(autopay.executeAttempt(attemptId)).resolves.toMatchObject({ status: 'processing' });
        expect(await attempt().first()).toMatchObject({ status: 'processing' });
      });

      it('reports a decline as failed when the attempt was closed during the charge', async () => {
        const { autopay, attemptId, attempt } = await seedAttempt();
        directPayment.charge.mockImplementation(async () => {
          await attempt().update({ status: 'cancelled' });
          return { status: 'failed', paymentIntentId: 'pi_declined', failureCode: 'card_declined' };
        });
        await expect(autopay.executeAttempt(attemptId)).resolves.toEqual({ status: 'failed', retryAt: null, hard: false });
      });

      it('submits the claimed debit even if the attempt closes while links are retired', async () => {
        const { autopay, attemptId, attempt, payments } = await seedAttempt();
        chargeSucceeds();
        const { PaymentService } = await import('../../../../ee/server/src/lib/payments/PaymentService');
        const retire = vi.spyOn(PaymentService.prototype, 'expireActiveLinksForInvoice').mockImplementation(async () => {
          await attempt().update({ status: 'cancelled' });
          return { retired: 0, pending: 0 };
        });
        try {
          await autopay.executeAttempt(attemptId);
        } finally {
          retire.mockRestore();
        }
        expect(directPayment.charge).toHaveBeenCalledOnce();
        expect(await payments()).toHaveLength(1);
      });

      it('requests payment of a remaining balance after a succeeded attempt', async () => {
        const { autopay, invoiceId, attemptId } = await seedAttempt('succeeded');
        vi.mocked(publishWorkflowEvent).mockClear();
        await autopay.finishAutopayWithFallback(invoiceId, attemptId, 'payment_failed');
        expect(publishWorkflowEvent).toHaveBeenCalledWith(expect.objectContaining({ eventType: 'PAYMENT_FAILED' }));
      });

      it('lists only recovered debits once autopay is disabled', async () => {
        const ordinary = await seedAttempt('processing');
        const recovered = await seedAttempt('processing');
        await recovered.attempt().update({ submission_pending: false });
        await db('payment_provider_configs').whereIn('tenant', [ordinary.tenant, recovered.tenant])
          .update({ settings: { autopayEnabled: false } });
        temporalTest.client = { workflow: { getHandle: () => ({
          describe: async () => { throw Object.assign(new Error('missing'), { name: 'WorkflowNotFoundError' }); },
        }) } };
        try {
          const work = await (await loadActivities()).listAutopayReconcileWork();
          expect(work.filter((item: any) => item.tenantId === ordinary.tenant)).toEqual([]);
          expect(work.filter((item: any) => item.tenantId === recovered.tenant))
            .toEqual([expect.objectContaining({ invoiceId: recovered.invoiceId, resumeProtectedAttempt: true })]);
        } finally {
          temporalTest.client = undefined;
        }
      });

      it('reconciles an ordinary attempt, not a recovered one, while an import holds the tenant', async () => {
        const ordinary = await seedAttempt('processing');
        const recovered = await seedAttempt('processing');
        await recovered.attempt().update({ submission_pending: false });
        await db('tenants').whereIn('tenant', [ordinary.tenant, recovered.tenant])
          .update({ suspended_at: db.fn.now(), suspended_reason: 'amp_tenant_import' });
        directPayment.retrieveIntent.mockResolvedValue({
          id: 'pi_held', status: 'succeeded', amount: 50_000, amount_received: 50_000,
        });
        const activities = await loadActivities();
        const reconcile = ({ tenant, invoiceId, attemptId }: typeof ordinary) =>
          activities.reconcileAutopayAttempt({ tenantId: tenant, invoiceId, attemptId });
        await expect(reconcile(ordinary)).resolves.toEqual({ status: 'succeeded' });
        await expect(reconcile(recovered)).rejects.toThrow('TENANT_IMPORT_ACTIVE');
      });

      async function retire(tenant: string, invoiceId: string) {
        const { PaymentService } = await import('../../../../ee/server/src/lib/payments/PaymentService');
        const service = await PaymentService.create(tenant);
        await service.expireActiveLinksForInvoice(invoiceId, 'invoice_not_payable', 'paid');
      }

      it.each([
        { kind: 'ordinary', metadata: {}, status: 'expired' },
        { kind: 'guarded', metadata: { collection_guarded: true }, status: 'expire_pending' },
        { kind: 'legacy credit expiration', metadata: { legacy_credit_expiration: true }, status: 'expire_pending' },
      ])('with no provider configured retires a $kind link as $status', async ({ metadata, status }) => {
        const { tenant, invoiceId } = await seedOrdinaryInvoice();
        await db('payment_provider_configs').where({ tenant }).delete();
        const { externalLinkId, link } = await seedCheckout(tenant, invoiceId);
        await db('invoice_payment_links').where({ tenant, external_link_id: externalLinkId })
          .update({ metadata: JSON.stringify(metadata) });
        await retire(tenant, invoiceId);
        expect(await link()).toMatchObject({ status });
      });

      it('with no provider configured keeps a credit-protected link pending after rollback', async () => {
        const { tenant, invoiceId } = await seedHeldDirectInvoice();
        featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
        await db('payment_provider_configs').where({ tenant }).delete();
        const { link } = await seedCheckout(tenant, invoiceId);
        await retire(tenant, invoiceId);
        expect(await link()).toMatchObject({ status: 'expire_pending' });
      });

      it('closes an ordinary link on the provider status after an expiration error', async () => {
        const { tenant, invoiceId } = await seedOrdinaryInvoice();
        const { externalLinkId, link } = await seedCheckout(tenant, invoiceId);
        directPayment.expireLink.mockRejectedValue(new Error('Session is not open'));
        directPayment.linkStatus.mockResolvedValue({
          paymentId: externalLinkId, status: 'cancelled', amount: 45_000, currency: 'USD', createdAt: new Date(),
          checkout: { sessionId: externalLinkId, status: 'open', paymentStatus: 'unpaid' },
        });
        await retire(tenant, invoiceId);
        expect(await link()).toMatchObject({ status: 'expired' });
      });

      it('reports the provider status of a completed ordinary Checkout', async () => {
        const { tenant, invoiceId } = await seedOrdinaryInvoice();
        const { externalLinkId } = await seedCheckout(tenant, invoiceId);
        directPayment.linkStatus.mockResolvedValue({
          paymentId: 'pi_cancelled', status: 'cancelled', amount: 45_000, currency: 'USD', createdAt: new Date(),
          checkout: { sessionId: externalLinkId, status: 'complete', paymentStatus: 'unpaid', intentStatus: 'canceled' },
        });
        const { PaymentService } = await import('../../../../ee/server/src/lib/payments/PaymentService');
        await expect((await PaymentService.create(tenant)).getInvoicePaymentStatus(invoiceId))
          .resolves.toMatchObject({ status: 'cancelled' });
      });
    });

    async function seedOrdinaryProcessingAttempt() {
      vi.stubEnv('EDITION', 'enterprise');
      vi.stubEnv('NEXT_PUBLIC_EDITION', 'enterprise');
      const tenant = await createTenant(db, 'Ordinary autopay reconciliation');
      const { invoiceId, clientId, profileId } = await seedCreditInvoice(tenant, { profile: true, credit: 0 });
      const { autopay } = await seedDirectEnrollment(tenant, clientId, profileId!);
      await db('invoices').where({ tenant, invoice_id: invoiceId }).update({ status: 'sent', finalized_at: db.fn.now() });
      const prepared = await autopay.prepareInvoiceAutopay(invoiceId);
      if (!('attemptId' in prepared)) throw new Error(prepared.reason);
      const { attemptId } = prepared;
      const attempt = () => db('invoice_autopay_attempts').where({ tenant, attempt_id: attemptId });
      await attempt().update({ status: 'processing', payment_intent_id: 'pi_ordinary_debit', updated_at: db.fn.now() });
      directPayment.retrieveIntent.mockResolvedValue({
        id: 'pi_ordinary_debit', status: 'succeeded', amount: 50_000, amount_received: 50_000,
        metadata: { autopay_attempt_id: attemptId },
      });
      const payments = () => db('invoice_payments').where({ tenant, invoice_id: invoiceId });
      const payElsewhere = async () => {
        const { recordExternalPayment } = await import('@alga-psa/billing/services/accountingSync/recordExternalPayment');
        expect(await recordExternalPayment(db, tenant, {
          invoiceId, amount: 50_000, provider: 'check', referenceNumber: 'paid-by-check',
          currency: 'USD', source: 'online_payment',
        })).toMatchObject({ success: true });
      };
      return { tenant, invoiceId, autopay, attemptId, attempt, payments, payElsewhere };
    }

    it.each([
      { caller: 'service', status: 'processing' },
      { caller: 'activity', status: 'processing' },
      { caller: 'service', status: 'cancelled' },
    ])('settles an ordinary flag-off $status attempt from the $caller when posting is refused', async ({ caller, status }) => {
      featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
      const { tenant, invoiceId, autopay, attemptId, attempt, payments, payElsewhere } =
        await seedOrdinaryProcessingAttempt();
      await payElsewhere();
      await attempt().update({ status });
      const ledger = await payments();
      const { PaymentService } = await import('../../../../ee/server/src/lib/payments/PaymentService');
      const posting = vi.spyOn(PaymentService.prototype, 'recordAutoPaySuccess');
      try {
        // A runtime path keeps the worker out of the server project's build graph.
        const activities = fileURLToPath(new URL(
          '../../../../ee/temporal-workflows/src/activities/autopay-activities.ts', import.meta.url));
        const result = caller === 'activity'
          ? await (await import(activities)).reconcileAutopayAttempt({ tenantId: tenant, invoiceId, attemptId })
          : await autopay.reconcileAttempt(attemptId);
        expect(result).toEqual({ status: 'succeeded' });
        expect(await posting.mock.results[0].value).toMatchObject({ success: false });
      } finally {
        posting.mockRestore();
      }
      // As on main, only a processing row moves to succeeded.
      expect(await attempt().first()).toMatchObject(status === 'processing'
        ? { status: 'succeeded', payment_intent_id: 'pi_ordinary_debit', processed_at: expect.any(Date) }
        : { status: 'cancelled', payment_intent_id: 'pi_ordinary_debit' });
      expect(await payments()).toEqual(ledger);
    });

    it('keeps the refusal on the execute path for a flag-off processing claim', async () => {
      featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
      const { autopay, attemptId, attempt, payments } = await seedOrdinaryProcessingAttempt();
      // Past the replay window, execution reconciles the claim instead of resubmitting it.
      await attempt().update({ submission_pending: null, updated_at: db.raw("now() - interval '25 hours'") });
      const { PaymentService } = await import('../../../../ee/server/src/lib/payments/PaymentService');
      const posting = vi.spyOn(PaymentService.prototype, 'recordAutoPaySuccess')
        .mockResolvedValue({ success: false, error: 'Posting refused' } as any);
      try {
        await expect(autopay.executeAttempt(attemptId)).rejects.toThrow('Posting refused');
        expect(posting).toHaveBeenCalledOnce();
      } finally {
        posting.mockRestore();
      }
      expect(await attempt().first()).toMatchObject({ status: 'processing' });
      expect(await payments()).toEqual([]);
      expect(directPayment.charge).not.toHaveBeenCalled();
    });

    it('leaves a verified attempt unsettled when posting is refused', async () => {
      const { autopay, attemptId, attempt, payments, payElsewhere } = await seedOrdinaryProcessingAttempt();
      await payElsewhere();
      const ledger = await payments();
      await expect(autopay.reconcileAttempt(attemptId)).rejects.toThrow();
      expect(await attempt().first()).toMatchObject({ status: 'processing' });
      expect(await payments()).toEqual(ledger);
    });

    it.each([true, false])('completes a credit-recovered attempt only with its matching posting (flag %s)', async (enabled) => {
      const { tenant, invoiceId, autopay, attemptId } = await recoveredCheckoutFixture();
      const intentId = 'pi_recovered_debit';
      directPayment.charge.mockResolvedValueOnce({ status: 'processing', paymentIntentId: intentId });
      expect(await autopay.executeAttempt(attemptId)).toMatchObject({ status: 'processing' });
      const request = directPayment.charge.mock.calls[0][0];
      directPayment.retrieveIntent.mockResolvedValue(autopayIntentEvidence(tenant, request, intentId));
      const { recordExternalPayment } = await import('@alga-psa/billing/services/accountingSync/recordExternalPayment');
      expect(await recordExternalPayment(db, tenant, {
        invoiceId, amount: 45_000, provider: 'check', referenceNumber: 'paid-by-check',
        currency: 'USD', source: 'online_payment',
      })).toMatchObject({ success: true });
      featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, enabled);
      const attempt = () => db('invoice_autopay_attempts').where({ tenant, attempt_id: attemptId }).first();

      const refused = await autopay.reconcileAttempt(attemptId).catch((error: Error) => error);
      expect(refused).not.toEqual({ status: 'succeeded' });
      expect(await attempt()).toMatchObject({ status: 'processing' });
      await expectCheckoutLedger(tenant, invoiceId, [45_000]);

      await db('invoice_payments').insert({
        tenant, payment_id: randomUUID(), invoice_id: invoiceId, amount: 45_000, payment_date: host.clock.now(),
        payment_method: 'stripe', status: 'completed', reference_number: intentId,
      });
      expect(await autopay.reconcileAttempt(attemptId)).toEqual({ status: 'succeeded' });
      expect(await attempt()).toMatchObject({ status: 'succeeded', payment_intent_id: intentId });
      expect(await db('invoice_payments').where({ tenant, invoice_id: invoiceId })).toHaveLength(2);
    });

    async function payPart(tenant: string, invoiceId: string) {
      const { recordExternalPayment } = await import('@alga-psa/billing/services/accountingSync/recordExternalPayment');
      expect(await recordExternalPayment(db, tenant, {
        invoiceId, amount: 15_000, provider: 'check', referenceNumber: 'partial-check',
        currency: 'USD', source: 'online_payment',
      })).toMatchObject({ success: true });
    }

    async function reminderAmount(tenant: string, invoiceId: string) {
      const { getAlgaPayInvoiceEmailCollection } = await import('@alga-psa/billing/services/algapay/hostedLinkResolver');
      return getAlgaPayInvoiceEmailCollection(db, tenant, invoiceId, 'reminder');
    }

    it('delegated: publishes and reminds for the recovered balance, then follows a partial payment', async () => {
      const tenant = await createTenant(db, 'S11 S12 delegated amounts');
      const { connectionId, remoteConnectionId } = await connectTenant(tenant, { enabledCapabilities: { card: true } });
      const { invoiceId } = await seedCreditInvoice(tenant);
      await db.transaction((trx) => finalizeInvoiceWithKnex(invoiceId, trx, tenant, null));
      await makeEngine().runTenantSync(tenant);
      await expectCheckoutLedger(tenant, invoiceId, []);
      expect(await readRequests(remoteConnectionId)).toEqual([expect.objectContaining({ amount: 45_000 })]);
      expect(await reminderAmount(tenant, invoiceId)).toMatchObject({ balanceDue: 45_000, reason: null });

      await payPart(tenant, invoiceId);
      // The amendment is stamped with wall-clock time; the sync clock is simulated.
      host.clock.advance(Math.max(0, Date.now() - host.clock.now().getTime()) + 60_000);
      const { registerAlgaPayDelegationMutationHandlers } = await import('@alga-psa/billing/services/algapay/delegationMutationHandlers');
      const engine = makeEngine();
      registerAlgaPayDelegationMutationHandlers(
        (engine as unknown as { registry: Parameters<typeof registerAlgaPayDelegationMutationHandlers>[0] }).registry,
      );
      await engine.runTenantSync(tenant);
      expect(await readRequests(remoteConnectionId)).toEqual([expect.objectContaining({ amount_remaining: 30_000 })]);
      expect(await reminderAmount(tenant, invoiceId)).toMatchObject({ balanceDue: 30_000, reason: null });
    });

    it('released to direct: Checkout and reminders follow the recovered balance and a partial payment', async () => {
      const { tenant, invoiceId, service } = await recoveredCheckoutFixture();
      const sessions = new Map<string, { amount: number; open: boolean; url: string }>();
      directPayment.reserveLink.mockImplementation(async (params) => {
        const id = `cs_amount_${sessions.size}`;
        const session = { amount: params.line_items[0].price_data.unit_amount, open: true, url: `https://checkout.stripe.com/${id}` };
        sessions.set(id, session);
        return { id, status: 'open', url: session.url };
      });
      directPayment.linkStatus.mockImplementation(async (id) => {
        const session = sessions.get(id)!;
        const open = openCheckout(tenant, invoiceId, id, session.amount, session.url);
        return session.open ? open
          : { ...open, status: 'cancelled', checkout: { ...open.checkout!, status: 'expired', url: null } };
      });
      directPayment.expireLink.mockImplementation(async (id: string) => { sessions.get(id)!.open = false; });
      const amounts = () => [...sessions.values()].map(({ amount, open }) => ({ amount, open }));

      expect(await service.getOrCreatePaymentLink(invoiceId)).toMatchObject({ externalLinkId: 'cs_amount_0' });
      expect(amounts()).toEqual([{ amount: 45_000, open: true }]);
      expect(await reminderAmount(tenant, invoiceId)).toMatchObject({ balanceDue: 45_000 });

      await payPart(tenant, invoiceId);
      expect(await reminderAmount(tenant, invoiceId)).toMatchObject({ balanceDue: 30_000 });
      expect(await service.getOrCreatePaymentLink(invoiceId)).toMatchObject({ externalLinkId: 'cs_amount_1' });
      expect(amounts()).toEqual([{ amount: 45_000, open: false }, { amount: 30_000, open: true }]);
    });

    it.each([0, 15_000])('released to direct: autopay charges the current balance (partial payment %i)', async (partial) => {
      const { tenant, invoiceId, autopay, attemptId } = await recoveredCheckoutFixture();
      const attempt = () => db('invoice_autopay_attempts').where({ tenant, attempt_id: attemptId }).first();
      // Scheduled for the recovered $450, not the $500 gross.
      expect(Number((await attempt()).amount)).toBe(45_000);
      if (partial) await payPart(tenant, invoiceId);
      expect(await autopay.executeAttempt(attemptId)).toEqual({ status: 'succeeded' });
      expect(directPayment.charge).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ attemptId, amount: 45_000 - partial }),
      );
      await expectCheckoutLedger(tenant, invoiceId, partial ? [partial, 45_000 - partial] : [45_000]);
    });

    it.each(['no attempt', 'scheduled attempt', 'unsubmitted claim', 'reserved submission'] as const)(
      'a repayment hold over released credit starts no direct autopay (%s)', async (state) => {
        const { tenant, invoiceId, autopay, attemptId } = await recoveredCheckoutFixture();
        const attempts = () => db('invoice_autopay_attempts').where({ tenant, invoice_id: invoiceId });
        const delegation = () => db('algapay_invoice_delegations').where({ tenant, invoice_id: invoiceId });
        if (state === 'no attempt') await attempts().delete();
        if (state === 'unsubmitted claim') {
          directPayment.prepareCharge.mockRejectedValueOnce(new Error('Stopped before Stripe submission'));
          await expect(autopay.executeAttempt(attemptId)).rejects.toThrow('Stopped before Stripe submission');
        }
        if (state === 'reserved submission') {
          directPayment.charge.mockRejectedValueOnce(new Error('Synthetic lost charge response'));
          expect(await autopay.executeAttempt(attemptId)).toMatchObject({ status: 'processing' });
          directPayment.retrieveIntent.mockResolvedValue(null);
        }
        const chargedBefore = directPayment.charge.mock.calls.length;
        expect((await delegation().first()).coordination_state)
          .toMatchObject({ initial_credit_released_to_direct: true });
        await delegation().update({
          coordination_state: db.raw('coordination_state || ?::jsonb', [
            JSON.stringify({ repayment_hold_adjustment_id: randomUUID() }),
          ]),
        });

        const claimed = state === 'unsubmitted claim' || state === 'reserved submission';
        expect(await autopay.listAutopayReconcileWork()).toEqual(
          claimed ? [{ invoiceId, hasOpenAttempt: true, resumeProtectedAttempt: true }] : [],
        );
        expect(await autopay.prepareInvoiceAutopay(invoiceId)).toMatchObject(
          claimed ? { attemptId } : { status: 'skip', reason: 'not_direct_owner' },
        );
        if (state === 'scheduled attempt') {
          expect(await autopay.createRetryAttempt(attemptId, new Date().toISOString())).toEqual({ status: 'skip' });
          expect(await autopay.executeAttempt(attemptId)).toMatchObject({ status: 'cancelled' });
        }
        if (state === 'unsubmitted claim') {
          expect(await autopay.executeAttempt(attemptId)).toMatchObject({ status: 'cancelled' });
        }
        if (state === 'reserved submission') {
          expect(await autopay.reconcileAttempt(attemptId)).toMatchObject({ status: 'unresolved' });
          expect(await autopay.executeAttempt(attemptId)).toMatchObject({ status: 'processing' });
        }
        expect(directPayment.charge).toHaveBeenCalledTimes(chargedBefore);
        expect((await attempts()).map((row) => row.status)).toEqual(
          state === 'no attempt' ? [] : [state === 'reserved submission' ? 'processing' : 'cancelled'],
        );
        await expectCheckoutLedger(tenant, invoiceId, []);
      });

    it.each(['recovery', 'verified'] as const)('keeps one Checkout claim when the %s path claims first', async (first) => {
      const { tenant, invoiceId, service } = await recoveredCheckoutFixture();
      const { listOutstandingInvoicePaymentLinks } = await import('@alga-psa/billing/services/directCollectionState');
      const claimVerified = () => (service as unknown as {
        reserveCheckout(id: string, request: { amount: number; currency: string; expiresAt: Date }): Promise<string | null>;
      }).reserveCheckout(invoiceId, { amount: 45_000, currency: 'USD', expiresAt: new Date(Date.now() + 3_600_000) });
      directPayment.reserveLink.mockRejectedValue(new Error('Synthetic lost Checkout response'));
      if (first === 'recovery') {
        await expect(service.getOrCreatePaymentLink(invoiceId)).rejects.toThrow('Synthetic lost Checkout response');
        expect(await claimVerified()).toBeNull();
      } else {
        expect(await claimVerified()).toEqual(expect.any(String));
        // The other writer's claim has no request to replay, so it only holds.
        expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
        expect(directPayment.reserveLink).not.toHaveBeenCalled();
      }
      expect(await db('invoice_payment_links').where({ tenant, invoice_id: invoiceId }))
        .toMatchObject([{ status: 'checkout_creating', amount: 45_000 }]);
      expect(await hasPendingDirectCheckout(db, tenant, invoiceId)).toBe(true);
      expect(await listOutstandingInvoicePaymentLinks(db, tenant, invoiceId)).toHaveLength(1);
    });

    async function expectCheckoutLedger(tenant: string, invoiceId: string, amounts: number[]) {
      const [invoice, credits, payments] = await Promise.all([
        db('invoices').where({ tenant, invoice_id: invoiceId }).first(),
        db('credit_allocations').where({ tenant, invoice_id: invoiceId }),
        db('invoice_payments').where({ tenant, invoice_id: invoiceId }),
      ]);
      expect(Number(invoice.total_amount)).toBe(50_000);
      expect(Number(invoice.credit_applied)).toBe(5_000);
      expect(credits.map((row) => Number(row.amount))).toEqual([5_000]);
      expect(payments.map((row) => Number(row.amount)).sort((a, b) => a - b)).toEqual(amounts);
      const balance = 45_000 - amounts.reduce((sum, amount) => sum + amount, 0);
      expect(Number(invoice.total_amount) - Number(invoice.credit_applied)
        - payments.reduce((sum, row) => sum + Number(row.amount), 0)).toBe(balance);
      if (amounts.length) expect(invoice.status).toBe(balance === 0 ? 'paid' : 'partially_applied');
    }

    it.each([
      { flagEnabled: true, initialStatus: 'active' },
      { flagEnabled: false, initialStatus: 'active' },
      { flagEnabled: false, initialStatus: 'expire_pending' },
    ])('T022 keeps autopay scheduled across Checkout expiration failures ($initialStatus, flag $flagEnabled)', async ({ flagEnabled, initialStatus }) => {
      const { tenant, invoiceId, autopay, remoteConnectionId } = await seedHeldDirectInvoice();
      featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, flagEnabled);
      const engine = makeEngine();
      await engine.runTenantSync(tenant);
      const attempt = await autopay.prepareInvoiceAutopay(invoiceId);
      if (!('attemptId' in attempt)) throw new Error(attempt.reason);
      const { externalLinkId, link } = await seedCheckout(tenant, invoiceId, initialStatus);
      directPayment.expireLink.mockRejectedValue(new Error('Stripe unavailable'));

      for (let retry = 0; retry < 2; retry++) {
        await expect(autopay.executeAttempt(attempt.attemptId)).rejects.toThrow(/Checkout/);
        expect(await link()).toMatchObject({ status: 'expire_pending' });
        expect(await db('invoice_autopay_attempts').where({ tenant, attempt_id: attempt.attemptId }).first())
          .toMatchObject({ status: 'scheduled', payment_intent_id: null });
        expect(directPayment.expireLink).toHaveBeenCalledTimes(retry + 1);
        expect(directPayment.expireLink).toHaveBeenLastCalledWith(externalLinkId, {
          requirePaymentVerification: true,
        });
        expect(directPayment.charge).not.toHaveBeenCalled();
      }
      await expectCheckoutLedger(tenant, invoiceId, []);
      directPayment.linkStatus.mockResolvedValue({
        paymentId: externalLinkId, status: 'cancelled', amount: 45_000, currency: 'USD', createdAt: new Date(),
        checkout: {
          sessionId: externalLinkId, status: 'expired', paymentStatus: 'unpaid',
          metadata: { tenant_id: tenant, invoice_id: invoiceId },
        },
      });
      // An intentless read cannot retire an unfinished expiration. The
      // exact signed expiry lets the next read corroborate the unused session.
      await expect(autopay.executeAttempt(attempt.attemptId)).rejects.toThrow(/Checkout/);
      expect(directPayment.charge).not.toHaveBeenCalled();
      const { PaymentService } = await import('../../../../ee/server/src/lib/payments/PaymentService');
      const service = await PaymentService.create(tenant);
      expect(await service.processWebhookEvent({
        eventId: 'evt_unused_after_expiration_retry', eventType: 'checkout.session.expired',
        provider: 'stripe', invoiceId, externalLinkId, status: 'cancelled',
        payload: { data: { object: {
          id: externalLinkId, status: 'expired', payment_status: 'unpaid', payment_intent: null,
          metadata: { tenant_id: tenant, invoice_id: invoiceId },
        } } },
      })).toMatchObject({ retryDelivery: true });
      expect(await autopay.executeAttempt(attempt.attemptId)).toEqual({ status: 'succeeded' });
      expect(await link()).toMatchObject({ status: 'expired' });
      expect(await autopay.executeAttempt(attempt.attemptId)).toEqual({ status: 'succeeded' });
      await engine.runTenantSync(tenant);
      expect(directPayment.charge).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ amount: 45_000 }));
      await expectCheckoutLedger(tenant, invoiceId, [45_000]);
      expect(await readRequests(remoteConnectionId)).toHaveLength(0);
      expect(await db('algapay_attempt_reservations').where({ tenant })).toHaveLength(0);
    });

    it('T022 waits for a successful Checkout to post across retries after flag rollback', async () => {
      const { tenant, invoiceId, autopay, remoteConnectionId } = await seedHeldDirectInvoice();
      const engine = makeEngine();
      await engine.runTenantSync(tenant);
      const attempt = await autopay.prepareInvoiceAutopay(invoiceId);
      if (!('attemptId' in attempt)) throw new Error(attempt.reason);
      const { externalLinkId, link } = await seedCheckout(tenant, invoiceId);
      const paymentIntentId = 'pi_t022_checkout_delayed';
      reportPaidCheckout(tenant, invoiceId, externalLinkId, paymentIntentId);

      await expect(autopay.executeAttempt(attempt.attemptId)).rejects.toThrow(/Checkout/);
      expect(await link()).toMatchObject({ status: 'completed', metadata: { payment_intent: paymentIntentId } });
      featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
      await expect(autopay.executeAttempt(attempt.attemptId)).rejects.toThrow(/Checkout/);
      // Earlier expiration cleanup could record completion without the intent.
      await db('invoice_payment_links').where({ tenant, external_link_id: externalLinkId })
        .update({ metadata: db.raw("metadata - 'payment_intent'") });
      await expect(autopay.executeAttempt(attempt.attemptId)).rejects.toThrow(/Checkout/);
      expect(await link()).toMatchObject({ status: 'completed', metadata: { payment_intent: paymentIntentId } });
      expect(await db('invoice_autopay_attempts').where({ tenant, attempt_id: attempt.attemptId }).first())
        .toMatchObject({ status: 'scheduled', payment_intent_id: null });
      expect(directPayment.charge).not.toHaveBeenCalled();
      await expectCheckoutLedger(tenant, invoiceId, []);

      await postCheckout(tenant, invoiceId, externalLinkId, paymentIntentId);
      expect(await autopay.executeAttempt(attempt.attemptId)).toEqual({ status: 'cancelled', reason: 'invoice_settled' });
      await engine.runTenantSync(tenant);
      expect(directPayment.charge).not.toHaveBeenCalled();
      await expectCheckoutLedger(tenant, invoiceId, [45_000]);
      expect(await readRequests(remoteConnectionId)).toHaveLength(0);
      expect(await db('algapay_attempt_reservations').where({ tenant })).toHaveLength(0);
    });

    it.each([true, false])('T022 rechecks Checkout after preparing the Stripe charge (payment already posted %s)', async (postDuringPreflight) => {
      const { PaymentService } = await import('../../../../ee/server/src/lib/payments/PaymentService');
      const { tenant, invoiceId, autopay } = await seedHeldDirectInvoice();
      await makeEngine().runTenantSync(tenant);
      const attempt = await autopay.prepareInvoiceAutopay(invoiceId);
      if (!('attemptId' in attempt)) throw new Error(attempt.reason);
      const paymentIntentId = 'pi_t022_checkout_partial';
      let completedSessionId: string;
      directPayment.prepareCharge.mockImplementationOnce(async () => {
        ({ externalLinkId: completedSessionId } = await seedCheckout(tenant, invoiceId));
        reportPaidCheckout(tenant, invoiceId, completedSessionId, paymentIntentId, 15_000);
        const service = await PaymentService.create(tenant);
        await service.expireActiveLinksForInvoice(invoiceId, 'stale_balance');
        if (postDuringPreflight) {
          await postCheckout(tenant, invoiceId, completedSessionId, paymentIntentId, 15_000);
        }
      });

      await expect(autopay.executeAttempt(attempt.attemptId))
        .rejects.toThrow(postDuringPreflight ? /balance changed/ : /Checkout/);
      expect(await db('invoice_autopay_attempts').where({ tenant, attempt_id: attempt.attemptId }).first())
        .toMatchObject({ status: 'processing', submission_pending: true, payment_intent_id: null });
      expect(directPayment.charge).not.toHaveBeenCalled();
      if (!postDuringPreflight) {
        await postCheckout(tenant, invoiceId, completedSessionId!, paymentIntentId, 15_000);
      }
      expect(await autopay.executeAttempt(attempt.attemptId)).toEqual({ status: 'succeeded' });
      expect(directPayment.charge).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ amount: 30_000 }));
      await expectCheckoutLedger(tenant, invoiceId, [15_000, 30_000]);
    });

    it('T022 observes the winning attempt when another worker posts during preflight', async () => {
      const { tenant, invoiceId, autopay } = await seedHeldDirectInvoice();
      await makeEngine().runTenantSync(tenant);
      const attempt = await autopay.prepareInvoiceAutopay(invoiceId);
      if (!('attemptId' in attempt)) throw new Error(attempt.reason);
      directPayment.prepareCharge.mockImplementationOnce(async () => {
        expect(await autopay.executeAttempt(attempt.attemptId)).toEqual({ status: 'succeeded' });
      });

      expect(await autopay.executeAttempt(attempt.attemptId)).toEqual({ status: 'succeeded' });
      expect(directPayment.charge).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ amount: 45_000 }));
      await expectCheckoutLedger(tenant, invoiceId, [45_000]);
    });

    it.each([false, true])('T022 keeps a newer payable Checkout after an older completion (payment already posted %s)', async (paymentAlreadyPosted) => {
      const { PaymentService } = await import('../../../../ee/server/src/lib/payments/PaymentService');
      const { tenant, invoiceId, autopay, remoteConnectionId } = await seedHeldDirectInvoice();
      const engine = makeEngine();
      await engine.runTenantSync(tenant);
      const attempt = await autopay.prepareInvoiceAutopay(invoiceId);
      if (!('attemptId' in attempt)) throw new Error(attempt.reason);
      const older = await seedCheckout(tenant, invoiceId);
      const paymentIntentId = 'pi_t022_older_checkout';
      await db('invoice_payment_links').where({ tenant, external_link_id: older.externalLinkId })
        .update({ amount: 15_000, metadata: { payment_intent: paymentIntentId } });
      const service = await PaymentService.create(tenant);
      const payment = {
        provider: 'stripe' as const, payload: {}, invoiceId, paymentIntentId,
        amount: 15_000, currency: 'USD', status: 'succeeded' as const,
      };
      if (paymentAlreadyPosted) {
        expect(await service.processWebhookEvent({
          ...payment, eventId: 'evt_older_intent', eventType: 'payment_intent.succeeded',
        })).toMatchObject({ success: true, paymentRecorded: true });
      }

      const newer = await seedCheckout(tenant, invoiceId);
      await db('invoice_payment_links').where({ tenant, external_link_id: newer.externalLinkId }).update({ amount: 30_000 });
      directPayment.expireLink.mockRejectedValue(new Error('Stripe unavailable'));
      const completion = {
        ...payment, eventId: 'evt_older_checkout', eventType: 'checkout.session.completed',
        externalLinkId: older.externalLinkId,
      };
      expect(await service.processWebhookEvent(completion))
        .toMatchObject({ success: true, paymentRecorded: !paymentAlreadyPosted });
      expect(await service.processWebhookEvent(completion)).toMatchObject({ success: true, paymentRecorded: false });

      expect(await older.link()).toMatchObject({ status: 'completed' });
      expect(await newer.link()).toMatchObject({ status: 'active' });
      await expect(autopay.executeAttempt(attempt.attemptId)).rejects.toThrow(/Checkout/);
      expect(await newer.link()).toMatchObject({ status: 'expire_pending' });
      expect(directPayment.expireLink).toHaveBeenCalledExactlyOnceWith(newer.externalLinkId, {
        requirePaymentVerification: true,
      });
      expect(directPayment.charge).not.toHaveBeenCalled();
      expect(await db('invoice_autopay_attempts').where({ tenant, attempt_id: attempt.attemptId }).first())
        .toMatchObject({ status: 'scheduled', payment_intent_id: null });

      await postCheckout(tenant, invoiceId, newer.externalLinkId, 'pi_t022_newer_checkout', 30_000);
      expect(await autopay.executeAttempt(attempt.attemptId)).toEqual({ status: 'cancelled', reason: 'invoice_settled' });
      await engine.runTenantSync(tenant);
      expect(directPayment.charge).not.toHaveBeenCalled();
      expect(await readRequests(remoteConnectionId)).toHaveLength(0);
      await expectCheckoutLedger(tenant, invoiceId, [15_000, 30_000]);
    });

    it.each([0, 73])('T022 resumes a proven unsubmitted processing claim after %s hours', async (hours) => {
      const { tenant, invoiceId, autopay, service, attemptId } = await recoveredCheckoutFixture();
      const attempt = () => db('invoice_autopay_attempts').where({ tenant, attempt_id: attemptId });
      directPayment.prepareCharge.mockRejectedValueOnce(new Error('Stopped before Stripe submission'));
      await expect(autopay.executeAttempt(attemptId)).rejects.toThrow('Stopped before Stripe submission');
      expect(await attempt().first()).toMatchObject({
        status: 'processing', submission_pending: true, amount: 45_000, payment_intent_id: null,
      });
      expect(directPayment.charge).not.toHaveBeenCalled();
      expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
      expect(directPayment.reserveLink).not.toHaveBeenCalled();

      await attempt().update({ updated_at: new Date(Date.now() - hours * 3_600_000) });
      featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
      const { AutopayService } = await import('../../../../ee/server/src/lib/payments/AutopayService');
      const restarted = await AutopayService.create(tenant);
      expect(await restarted.listAutopayReconcileWork()).toEqual([{ invoiceId, hasOpenAttempt: true, resumeProtectedAttempt: true }]);
      const results = await Promise.all([
        restarted.reconcileAttempt(attemptId, hours > 72),
        restarted.executeAttempt(attemptId),
      ]);
      expect(results).toContainEqual({ status: 'succeeded' });
      expect(await restarted.reconcileAttempt(attemptId)).toEqual({ status: 'succeeded' });
      expect(await attempt().first()).toMatchObject({
        status: 'succeeded', submission_pending: false, payment_intent_id: 'pi_t022_synthetic',
      });
      expect(directPayment.charge).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ amount: 45_000 }));
      expect(directPayment.retrieveIntent).not.toHaveBeenCalled();
      await expectCheckoutLedger(tenant, invoiceId, [45_000]);
    });

    it.each(['creating', 'checkout_creating'])('T022 holds competing credit behind a %s claim after flag rollback', async (status) => {
      const { applyCreditToInvoiceInternal } = await import('@alga-psa/billing/services/creditApplicationService');
      const { tenant, invoiceId, profileId, invoice, service, attemptId } = await recoveredCheckoutFixture();
      const { client_id: clientId } = await invoice.clone().first('client_id');
      const transactionId = randomUUID();
      await db('transactions').insert({
        tenant, transaction_id: transactionId, client_id: clientId, billing_profile_id: profileId,
        amount: 1_000, type: 'credit_issuance', status: 'completed',
        description: 'Synthetic additional credit', currency_code: 'USD',
      });
      await db('credit_tracking').insert({
        tenant, credit_id: randomUUID(), client_id: clientId, billing_profile_id: profileId,
        transaction_id: transactionId, amount: 1_000, remaining_amount: 1_000, currency_code: 'USD', is_expired: false,
      });
      const claim = await seedCheckout(tenant, invoiceId, status);
      featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
      const applyCredit = () => runWithTenant(tenant, () => applyCreditToInvoiceInternal(
        tenant, { user_id: null } as Parameters<typeof applyCreditToInvoiceInternal>[1],
        clientId, invoiceId, 1_000, { systemPolicy: true },
      ));

      await expect(applyCredit()).rejects.toThrow(/Checkout session to finish/);
      expect(Number((await invoice.clone().first('credit_applied')).credit_applied)).toBe(5_000);
      await db('invoice_payment_links').where({ tenant, external_link_id: claim.externalLinkId }).update({ status: 'expired' });
      expect(await applyCredit()).toMatchObject({ appliedAmount: 1_000 });

      directPayment.reserveLink.mockResolvedValue({
        id: 'cs_t022_after_credit', status: 'open', url: 'https://checkout.stripe.com/confirmed-remainder',
      });
      directPayment.linkStatus.mockResolvedValue(openCheckout(tenant, invoiceId, 'cs_t022_after_credit', 44_000, 'https://checkout.stripe.com/confirmed-remainder'));
      expect(await service.getOrCreatePaymentLink(invoiceId)).toMatchObject({ externalLinkId: 'cs_t022_after_credit' });
      expect(directPayment.reserveLink).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ line_items: [expect.objectContaining({ price_data: expect.objectContaining({ unit_amount: 44_000 }) })] }),
        expect.any(String), false, expect.any(Function),
      );
      expect(await db('invoice_autopay_attempts').where({ tenant, attempt_id: attemptId }).first())
        .toMatchObject({ status: 'scheduled' });
      expect(directPayment.charge).not.toHaveBeenCalled();
    });

    it.each([
      'later-page acceptance', 'later-page absence', 'Checkout before reservation', 'Checkout after reservation',
      'Checkout posted after history read', 'Checkout processing before posting',
      'canceled Checkout with acceptance', 'canceled Checkout with absence',
    ])(
      'T022 reconciles actual Stripe history with %s',
      async (scenario) => {
        const { tenant, invoiceId, autopay, attemptId, service, remoteConnectionId } = await recoveredCheckoutFixture();
        const before = scenario === 'Checkout before reservation';
        const after = scenario === 'Checkout after reservation';
        const processing = scenario === 'Checkout processing before posting';
        const delayed = processing || scenario === 'Checkout posted after history read';
        const accepted = scenario.endsWith('acceptance');
        const canceled = scenario.startsWith('canceled');
        const canceledIntent = 'pi_prior_closed';
        const postedIntent = 'pi_existing_checkout';
        const postPriorCheckout = async () => {
          const { externalLinkId } = await seedCheckout(tenant, invoiceId);
          await postCheckout(tenant, invoiceId, externalLinkId, postedIntent, 15_000);
          await expectCheckoutLedger(tenant, invoiceId, [15_000]);
        };
        if (before) await postPriorCheckout();
        if (canceled) {
          const { externalLinkId, link } = await seedCheckout(tenant, invoiceId);
          directPayment.expireLink.mockRejectedValueOnce(new Error('Stripe Checkout is already expired'));
          directPayment.linkStatus.mockResolvedValue({
            paymentId: canceledIntent, status: 'cancelled', amount: 45_000, currency: 'USD', createdAt: new Date(),
            checkout: {
              sessionId: externalLinkId, status: 'expired', paymentStatus: 'unpaid', intentStatus: 'canceled',
              metadata: { tenant_id: tenant, invoice_id: invoiceId },
            },
          });
          await service.expireActiveLinksForInvoice(invoiceId, 'stale_balance');
          expect(await link()).toMatchObject({ status: 'expired', metadata: { payment_intent: canceledIntent } });
        }

        let reachedBoundary!: (request: ChargeSavedPaymentMethodRequest) => void;
        const boundary = new Promise<ChargeSavedPaymentMethodRequest>((resolve) => { reachedBoundary = resolve; });
        directPayment.charge.mockImplementationOnce((request) => {
          reachedBoundary(request);
          return new Promise(() => {});
        });
        void autopay.executeAttempt(attemptId);
        const request = await boundary;
        const attempt = () => db('invoice_autopay_attempts').where({ tenant, attempt_id: attemptId }).first();
        const reserved = (await attempt()).submission_reservation;
        expect(request.amount).toBe(before ? 30_000 : 45_000);
        if (after) await postPriorCheckout();

        const { StripePaymentProvider } = await import('../../../../ee/server/src/lib/payments/StripePaymentProvider');
        const adapter = new StripePaymentProvider(tenant);
        const historyEntry = (id: string, metadata: Record<string, string>) => ({
          id, status: 'succeeded', amount: 15_000, amount_received: 15_000, currency: 'usd',
          customer: request.customerId, metadata,
        });
        const canceledEntry = {
          ...historyEntry(canceledIntent, { tenant_id: tenant, invoice_id: invoiceId }),
          status: 'canceled', amount: 45_000, amount_received: 0,
        };
        const firstPage = Array.from({ length: 100 }, (_, index) =>
          historyEntry(`pi_other_${index}`, { invoice_id: `other-invoice-${index}` }));
        const settledCheckout = historyEntry(postedIntent, { tenant_id: tenant, invoice_id: invoiceId });
        let terminalObserved = before;
        const list = vi.fn(async ({ starting_after }: { starting_after?: string }) => {
          if (!starting_after) return { has_more: true, data: firstPage };
          expect(starting_after).toBe('pi_other_99');
          return {
            has_more: false,
            data: [
              ...(accepted ? [autopayIntentEvidence(tenant, request, 'pi_later_page')] : []),
              ...(terminalObserved ? [settledCheckout] : []),
              ...(canceled ? [canceledEntry] : []),
            ],
          };
        });
        Object.assign(adapter, {
          getAutopayProviderScope: async () => reserved.providerScope,
          stripe: { paymentIntents: { list } },
        });
        directPayment.observeReservedIntent.mockImplementation(adapter.observeReservedAutopayIntent.bind(adapter));
        vi.setSystemTime(new Date(Date.parse(reserved.reservedAt) + 73 * 3_600_000));
        featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
        const { AutopayService } = await import('../../../../ee/server/src/lib/payments/AutopayService');
        const worker = await AutopayService.create(tenant);
        expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
        list.mockResolvedValueOnce({ has_more: true, data: firstPage });
        if (delayed) {
          const observed = processing ? { ...settledCheckout, status: 'processing', amount_received: 0 } : settledCheckout;
          list.mockResolvedValueOnce({ has_more: false, data: [observed] });
        } else {
          list.mockRejectedValueOnce(new Error('Stripe continuation unavailable'));
        }
        expect(await worker.reconcileAttempt(attemptId, true)).toMatchObject({ status: 'unresolved', recoveryPending: true });
        expect(await attempt()).toMatchObject({ status: 'processing', payment_intent_id: null });
        expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
        if (delayed) {
          const receipt = await db('payment_webhook_events').where({
            tenant, invoice_id: invoiceId, event_type: 'psa.autopay.history_read',
          }).first();
          expect(receipt.event_data).toMatchObject({
            payment_intent_ids: [],
            checkout_evidence: [{ id: postedIntent, status: processing ? 'processing' : 'succeeded',
              currency: 'usd', amount: 15_000, amount_received: processing ? 0 : 15_000 }],
          });
          expect(receipt.event_data).not.toHaveProperty('unidentified_evidence');
          expect(await (await AutopayService.create(tenant)).reconcileAttempt(attemptId, true))
            .toMatchObject({ status: 'unresolved' });
          expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
          await postPriorCheckout();
          if (processing) {
            expect(await (await AutopayService.create(tenant)).reconcileAttempt(attemptId, true))
              .toMatchObject({ status: 'unresolved' });
            expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
            terminalObserved = true;
          }
          expect(await db('payment_webhook_events').where({ event_id: receipt.event_id }).first()).toEqual(receipt);
        }
        list.mockClear();
        expect(await worker.reconcileAttempt(attemptId, true)).toEqual(accepted
          ? { status: 'succeeded' }
          : { status: 'cancelled', reason: 'no_intent_found' });
        expect(list.mock.calls.map(([query]) => query.starting_after)).toEqual([undefined, 'pi_other_99']);
        if (canceled) {
          expect(await worker.reconcileAttempt(attemptId, true)).toEqual(accepted
            ? { status: 'succeeded' } : { status: 'cancelled', reason: 'no_intent_found' });
          expect(list).toHaveBeenCalledTimes(2);
        }
        expect(await attempt()).toMatchObject({ idempotency_key: request.idempotencyKey, amount: request.amount });

        const payments = accepted ? [45_000] : before || after || delayed ? [15_000] : [];
        await expectCheckoutLedger(tenant, invoiceId, payments);
        expect((await db('transactions').where({ tenant, invoice_id: invoiceId, type: 'payment' }))
          .map((row) => Number(row.amount))).toEqual(payments);
        if (!accepted) {
          const remaining = before || after || delayed ? 30_000 : 45_000;
          const sessionId = 'cs_after_complete_history';
          const url = 'https://checkout.stripe.com/after-complete-history';
          directPayment.reserveLink.mockResolvedValue({ id: sessionId, status: 'open', url });
          directPayment.linkStatus.mockResolvedValue(openCheckout(tenant, invoiceId, sessionId, remaining, url));
          expect(await service.getOrCreatePaymentLink(invoiceId)).toMatchObject({ externalLinkId: sessionId });
          expect(directPayment.reserveLink).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
              line_items: [expect.objectContaining({ price_data: expect.objectContaining({ unit_amount: remaining }) })],
            }),
            expect.any(String), false, expect.any(Function),
          );
        }
        expect(directPayment.charge).toHaveBeenCalledTimes(1);
        expect(await readRequests(remoteConnectionId)).toHaveLength(0);
      },
    );

    async function interruptedLegacyAutopay(recover = true, amount = 50_000, {
      parkCard = false, boundIntentId = null, rollbackFlag = true,
    }: { parkCard?: boolean; boundIntentId?: string | null; rollbackFlag?: boolean } = {}) {
      vi.stubEnv('EDITION', 'enterprise');
      vi.stubEnv('NEXT_PUBLIC_EDITION', 'enterprise');
      const fixture = await seedHeldDirectInvoice();
      const { tenant, invoiceId, invoice, profileId, paymentMethodId, remoteConnectionId } = fixture;
      const startedAt = new Date();
      const attemptId = randomUUID();
      const attempts = () => db('invoice_autopay_attempts').where({ tenant, invoice_id: invoiceId });
      const attempt = () => attempts().where({ attempt_id: attemptId }).first();
      const unmarked = { submission_pending: null, submission_reservation: null };
      const clientId = (await invoice.clone().first()).client_id;
      await attempts().insert({
        tenant, invoice_id: invoiceId, attempt_id: attemptId, billing_profile_id: profileId,
        payment_method_id: paymentMethodId, attempt_number: 1, scheduled_for: startedAt,
        created_at: startedAt, updated_at: startedAt, status: 'processing',
        amount, currency: 'USD', provider_type: 'stripe',
        idempotency_key: `autopay:${tenant}:${invoiceId}:${attemptId}`,
      });
      const { PaymentService } = await import('../../../../ee/server/src/lib/payments/PaymentService');
      const { AutopayService } = await import('../../../../ee/server/src/lib/payments/AutopayService');
      const service = await PaymentService.create(tenant);
      const allocations = () => db('credit_allocations').where({ tenant, invoice_id: invoiceId });
      await db.raw(`
        CREATE FUNCTION interrupt_legacy_credit() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'T022 interrupted legacy credit allocation'; END; $$;
        CREATE TRIGGER interrupt_legacy_credit AFTER INSERT ON credit_allocations
        FOR EACH ROW EXECUTE FUNCTION interrupt_legacy_credit();
      `);
      try {
        await makeEngine().runTenantSync(tenant);
        expect(await allocations()).toHaveLength(0);
        expect(await db('algapay_command_outbox').where({ tenant }).first()).toMatchObject({
          status: 'held_for_credit', last_error_code: 'automatic_credit_resolution_failed',
        });
        expect(await attempt()).toMatchObject({ ...unmarked, status: 'processing', payment_intent_id: null });
        expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
        expect(await readRequests(remoteConnectionId)).toHaveLength(0);
      } finally {
        await db.raw('DROP TRIGGER interrupt_legacy_credit ON credit_allocations; DROP FUNCTION interrupt_legacy_credit()');
      }
      host.clock.advance(120_000);
      if (recover) {
        await makeEngine().runTenantSync(tenant);
        expect(await db('algapay_command_outbox').where({ tenant }).first()).toMatchObject({
          status: 'cancelled', last_error_code: 'direct_collection_before_publish',
        });
        expect((await allocations()).map((row) => Number(row.amount))).toEqual([5_000]);
        expect(Number((await invoice.clone().first()).total_amount)).toBe(50_000);
        expect(Number((await invoice.clone().first()).credit_applied)).toBe(5_000);
      }
      const savedCard = () => db('payment_methods').where({ tenant, payment_method_id: paymentMethodId });
      if (boundIntentId) await attempts().update({ payment_intent_id: boundIntentId });
      if (parkCard) {
        const before = await savedCard().first();
        expect(before.status).toBe('active');
        const { invoiceId: otherInvoice } = await seedDraftInvoice(tenant, {
          clientId, billingProfileId: profileId, totalAmount: amount, status: 'sent',
        });
        const otherAttempt = randomUUID();
        await db('invoice_autopay_attempts').insert({
          tenant, invoice_id: otherInvoice, attempt_id: otherAttempt, billing_profile_id: profileId,
          payment_method_id: paymentMethodId, attempt_number: 1, scheduled_for: startedAt, status: 'processing',
          amount, currency: 'USD', provider_type: 'stripe', idempotency_key: `autopay:${tenant}:${otherInvoice}:${otherAttempt}`,
        });
        // The flag is still on, so the decline is verified against current Stripe evidence.
        directPayment.retrieveIntent.mockResolvedValueOnce({
          id: 'pi_other_invoice_decline', status: 'requires_payment_method',
          last_payment_error: { code: 'card_declined', decline_code: 'expired_card' },
        });
        await (await AutopayService.create(tenant)).handleProviderEvent({
          eventId: 'evt_other_invoice_decline', eventType: 'payment_intent.payment_failed',
          provider: 'stripe', status: 'failed', invoiceId: otherInvoice, autopayAttemptId: otherAttempt,
          paymentIntentId: 'pi_other_invoice_decline', amount, currency: 'USD',
          payload: { data: { object: { last_payment_error: { code: 'card_declined', decline_code: 'expired_card' } } } },
        });
        const parked = await savedCard().first();
        expect(parked).toMatchObject({
          status: 'requires_update', external_customer_id: before.external_customer_id,
          external_payment_method_id: before.external_payment_method_id,
        });
        expect(parked.updated_at.getTime()).toBeGreaterThan(Math.max(before.updated_at.getTime(), startedAt.getTime()));
        expect(await attempt()).toMatchObject({ ...unmarked, status: 'processing', payment_intent_id: boundIntentId });
      }
      if (rollbackFlag) featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
      directPayment.retrieveIntent.mockResolvedValue(null);
      vi.setSystemTime(new Date(startedAt.getTime() + 73 * 3_600_000));
      const { StripePaymentProvider } = await import('../../../../ee/server/src/lib/payments/StripePaymentProvider');
      const adapter = new StripePaymentProvider(tenant);
      const list = vi.fn(async (_query: { starting_after?: string }) => ({ has_more: false, data: [] as unknown[] }));
      const retrieve = vi.fn();
      const customer = vi.fn(async () => ({ id: 'cus_t022', created: 1 }));
      Object.assign(adapter, {
        getAutopayProviderScope: directPayment.autopayScope,
        stripe: { customers: { retrieve: customer }, paymentIntents: { list, retrieve } },
      });
      directPayment.observeReservedIntent.mockImplementation(adapter.observeReservedAutopayIntent.bind(adapter));
      const request = { invoiceId, clientId, attemptId, billingProfileId: profileId!, amount,
        currency: 'USD', customerId: 'cus_t022', paymentMethodId: `pm_${paymentMethodId}` };
      const evidence = (id: string) => ({
        ...autopayIntentEvidence(tenant, request, id), created: Math.floor(startedAt.getTime() / 1000),
      });
      return { ...fixture, service, attemptId, attempt, attempts, startedAt, unmarked, list, retrieve, customer,
        evidence, savedCard, worker: () => AutopayService.create(tenant) };
    }

    function legacyAutopayDelivery(tenant: string, type: string, intent: object) {
      const secret = 'whsec_t022_' + tenant;
      const eventId = `evt_${randomUUID()}`;
      vi.stubEnv(`TENANT_${tenant}_stripe_payment_webhook_secret`, secret);
      const body = JSON.stringify({ id: eventId, object: 'event', type, data: { object: intent } });
      return {
        eventId,
        async deliver() {
          await db('payment_provider_configs').where({ tenant, provider_type: 'stripe' }).update({
              webhook_secret_vault_path: `tenant/${tenant}/stripe_payment_webhook_secret`,
          });
          const { POST } = await import('../../app/api/webhooks/stripe/payments/[tenantId]/route');
          const request = new NextRequest(`http://localhost/api/webhooks/stripe/payments/${tenant}`, {
            method: 'POST', body,
            headers: { 'stripe-signature': Stripe.webhooks.generateTestHeaderString({ payload: body, secret }) },
          });
          expect((await POST(request, { params: Promise.resolve({ tenantId: tenant }) })).status).toBe(200);
        },
      };
    }

    async function expectLegacyCheckout(tenant: string, invoiceId: string, service: Awaited<ReturnType<typeof interruptedLegacyAutopay>>['service'], amount: number) {
      const session = 'cs_legacy_absent';
      const url = 'https://checkout.stripe.com/legacy-absent';
      directPayment.reserveLink.mockResolvedValue({ id: session, status: 'open', url });
      directPayment.linkStatus.mockResolvedValue(openCheckout(tenant, invoiceId, session, amount, url));
      expect(await service.getOrCreatePaymentLink(invoiceId)).toMatchObject({ externalLinkId: session });
      expect(Number((await db('invoice_payment_links').where({ tenant, invoice_id: invoiceId, external_link_id: session }).first()).amount)).toBe(amount);
      expect(directPayment.reserveLink).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ line_items: [{ price_data: { unit_amount: amount, currency: 'USD' } }] }),
        expect.any(String), false, expect.any(Function),
      );
      expect(directPayment.charge).not.toHaveBeenCalled();
    }

    it.each([false, true])('T022 legacy recovery releases conclusive absence at hour 73 after flag rollback (partial payment %s)', async (partial) => {
      const { tenant, invoiceId, service, attemptId, attempt, attempts, unmarked, worker, list } = await interruptedLegacyAutopay();
      const fresh = await worker();
      expect(await fresh.listAutopayReconcileWork()).toContainEqual({ invoiceId, hasOpenAttempt: true, resumeProtectedAttempt: true });
      expect(await fresh.prepareInvoiceAutopay(invoiceId, true)).toMatchObject({ attemptId, processingStartedAt: expect.any(String) });
      expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
      if (partial) {
        const { recordExternalPayment } = await import('@alga-psa/billing/services/accountingSync/recordExternalPayment');
        expect(await recordExternalPayment(db, tenant, {
          invoiceId, amount: 15_000, provider: 'check', referenceNumber: 't022-partial',
          currency: 'USD', source: 'online_payment',
        })).toMatchObject({ success: true });
      }
      expect(await fresh.reconcileAttempt(attemptId, true)).toEqual({ status: 'cancelled', reason: 'no_intent_found' });
      expect(await fresh.reconcileAttempt(attemptId, true)).toEqual({ status: 'cancelled', reason: 'no_intent_found' });
      await expect(fresh.createRetryAttempt(attemptId, new Date().toISOString())).rejects.toThrow(/closed recovered/);
      await fresh.finishAutopayWithFallback(invoiceId, attemptId, 'cancelled');
      expect(vi.mocked(publishWorkflowEvent).mock.calls.map(([event]) => event)
        .filter((event) => event.eventType === 'PAYMENT_FAILED' && event.ctx.tenantId === tenant)).toHaveLength(0);
      expect(await attempts()).toHaveLength(1);
      expect(await attempt()).toMatchObject({ ...unmarked, status: 'cancelled', payment_intent_id: null });
      expect(list).toHaveBeenCalledTimes(1);
      expect(directPayment.retrieveIntent).not.toHaveBeenCalled();
      await expectCheckoutLedger(tenant, invoiceId, partial ? [15_000] : []);
      await expectLegacyCheckout(tenant, invoiceId, service, partial ? 30_000 : 45_000);
    });

    it.each(['too early', 'no absence signal', 'credit held', 'ownership error', 'missing customer', 'reassigned customer', 'wrong Stripe account'] as const)(
      'T022 legacy recovery requires age, explicit absence, scope and readable ownership (%s)',
      async (scenario) => {
        const { tenant, invoiceId, service, attemptId, attempt, startedAt, unmarked, worker, list, customer, paymentMethodId } =
          await interruptedLegacyAutopay(scenario !== 'credit held');
        await db('payment_provider_configs').where({ tenant }).update({ settings: { autopayEnabled: false } });
        if (scenario === 'too early') vi.setSystemTime(new Date(startedAt.getTime() + 72 * 3_600_000 - 1));
        if (scenario === 'missing customer') await db('payment_methods').where({ tenant, payment_method_id: paymentMethodId })
          .update({ external_customer_id: null });
        if (scenario === 'reassigned customer') {
          await db('payment_methods').where({ tenant, payment_method_id: paymentMethodId })
            .update({ external_customer_id: 'cus_reassigned', updated_at: new Date(startedAt.getTime() + 1) });
          customer.mockResolvedValueOnce({ id: 'cus_reassigned', created: 1 });
        }
        if (scenario === 'wrong Stripe account') customer.mockResolvedValueOnce({ id: 'cus_other', created: 1 });
        ownershipFault.enabled = scenario === 'ownership error';
        try {
          const fresh = await worker();
          expect(await fresh.prepareInvoiceAutopay(invoiceId, true)).toMatchObject({ attemptId });
          expect(await fresh.reconcileAttempt(attemptId, scenario !== 'no absence signal'))
            .toMatchObject({ status: 'unresolved', recoveryPending: true });
          await fresh.finishAutopayWithFallback(invoiceId, attemptId, 'no_intent_found');
          await fresh.finishAutopayWithFallback(invoiceId, undefined, 'no_intent_found');
          if (scenario === 'ownership error') {
            await expect(service.getOrCreatePaymentLink(invoiceId)).rejects.toThrow(/collection ownership/);
          } else {
            expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
          }
          expect(directPayment.reserveLink).not.toHaveBeenCalled();
          expect(await attempt()).toMatchObject({ ...unmarked, status: 'processing', payment_intent_id: null });
          const read = scenario === 'too early' || scenario === 'no absence signal' || scenario === 'reassigned customer';
          expect(list).toHaveBeenCalledTimes(read ? 1 : 0);
          if (scenario === 'reassigned customer') expect(list).toHaveBeenCalledWith(expect.objectContaining({ customer: 'cus_reassigned' }));
          expect(directPayment.charge).not.toHaveBeenCalled();
        } finally {
          ownershipFault.enabled = false;
        }
      },
    );

    it.each(['later-page success', 'processing then settlement', 'webhook only', 'stale decline'] as const)(
      'T022 legacy recovery posts matching Stripe success once (%s)',
      async (scenario) => {
        const { tenant, invoiceId, service, attemptId, attempt, unmarked, worker, list, retrieve, evidence } = await interruptedLegacyAutopay(true, 45_000);
        const intent = evidence('pi_legacy_matching');
        const delivered = legacyAutopayDelivery(tenant, 'payment_intent.succeeded', intent);
        const fresh = await worker();
        if (scenario === 'webhook only') {
          await delivered.deliver();
          expect(await attempt()).toMatchObject({ ...unmarked, status: 'processing', payment_intent_id: null });
          expect(await db('payment_webhook_events').where({ tenant, external_event_id: delivered.eventId }).first())
            .toMatchObject({ processed: true, event_data: { data: { object: { id: intent.id } } } });
          expect(await fresh.reconcileAttempt(attemptId, true)).toMatchObject({ status: 'unresolved', recoveryPending: true });
          expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
          retrieve.mockResolvedValue(intent);
        } else if (scenario === 'later-page success') {
          const unrelated = { ...intent, id: 'pi_legacy_other', metadata: { invoice_id: randomUUID() } };
          list.mockResolvedValueOnce({ has_more: true, data: [unrelated] })
            .mockResolvedValueOnce({ has_more: false, data: [intent] });
        } else {
          const processing = { ...intent, status: 'processing', amount_received: 0 };
          list.mockResolvedValue({ has_more: false, data: [processing] });
          expect(await fresh.executeAttempt(attemptId)).toMatchObject({ status: 'processing', recoveryPending: true });
          expect(await (await worker()).reconcileAttempt(attemptId, true)).toMatchObject({ status: 'unresolved', recoveryPending: true });
          if (scenario === 'stale decline') {
            const declined = { ...processing, status: 'requires_payment_method', last_payment_error: { code: 'card_declined' } };
            await legacyAutopayDelivery(tenant, 'payment_intent.payment_failed', declined).deliver();
          }
          expect(await attempt()).toMatchObject({ ...unmarked, status: 'processing', payment_intent_id: null });
          expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
          list.mockResolvedValue({ has_more: false, data: [intent] });
        }

        expect(await (await worker()).reconcileAttempt(attemptId, true)).toMatchObject({ status: 'succeeded' });
        expect(await fresh.reconcileAttempt(attemptId, true)).toMatchObject({ status: 'succeeded' });
        await delivered.deliver();
        await delivered.deliver();
        expect(await attempt()).toMatchObject({ ...unmarked, status: 'succeeded', payment_intent_id: intent.id });
        await expectCheckoutLedger(tenant, invoiceId, [45_000]);
        expect(await db('transactions').where({ tenant, invoice_id: invoiceId, type: 'payment' })).toHaveLength(1);
        expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
        expect(directPayment.charge).not.toHaveBeenCalled();
        if (scenario === 'later-page success') {
          expect(list.mock.calls.map(([query]) => query.starting_after)).toEqual([undefined, 'pi_legacy_other']);
        }
      },
    );

    it.each(['provider error', 'lost page', 'malformed', 'later-page conflict', 'unidentified', 'interrupted write', 'Checkout processing', 'Checkout unpaid ledger'] as const)(
      'T022 legacy recovery retains uncertain evidence (%s)',
      async (scenario) => {
        const { tenant, invoiceId, service, attemptId, attempt, unmarked, worker, list, evidence } = await interruptedLegacyAutopay();
        const observed = evidence('pi_legacy_observed');
        const unrelated = { ...observed, id: 'pi_legacy_prior_page', metadata: { invoice_id: randomUUID() } };
        if (scenario === 'provider error') list.mockRejectedValueOnce(new Error('Synthetic Stripe unavailable'));
        if (scenario === 'lost page') list.mockResolvedValueOnce({ has_more: true, data: [unrelated] }).mockRejectedValueOnce(new Error('Synthetic Stripe page lost'));
        if (scenario === 'malformed') list.mockResolvedValueOnce({ has_more: true, data: [] });
        if (scenario === 'later-page conflict') list.mockResolvedValueOnce({ has_more: true, data: [observed] })
          .mockResolvedValueOnce({ has_more: false, data: [{ ...observed, id: 'pi_legacy_competing' }] });
        if (scenario === 'unidentified') list.mockResolvedValueOnce({ has_more: false, data: [{ ...observed, id: undefined }] });
        if (scenario.startsWith('Checkout')) {
          const { tenant_id, invoice_id } = observed.metadata;
          list.mockResolvedValueOnce({ has_more: false, data: [{ ...observed, metadata: { tenant_id, invoice_id },
            ...(scenario === 'Checkout processing' && { status: 'processing', amount_received: 0 }) }] });
        }
        const interrupted = scenario === 'interrupted write';
        if (interrupted) {
          list.mockResolvedValueOnce({ has_more: true, data: [unrelated] })
            .mockResolvedValueOnce({ has_more: false, data: [observed] });
          await db.raw(`
            CREATE FUNCTION interrupt_legacy_observation() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN RAISE EXCEPTION 'T022 interrupted legacy observation'; END; $$;
            CREATE TRIGGER interrupt_legacy_observation BEFORE INSERT OR UPDATE ON payment_webhook_events
            FOR EACH ROW WHEN (NEW.event_type = 'psa.autopay.history_read' AND
              (NEW.event_data->'payment_intent_ids' @> '["pi_legacy_observed"]'::jsonb OR NEW.processing_status = 'failed'))
            EXECUTE FUNCTION interrupt_legacy_observation();
          `);
        }
        const fresh = await worker();
        try {
          expect(await fresh.reconcileAttempt(attemptId, true)).toMatchObject({ status: 'unresolved', recoveryPending: true });
          if (interrupted) expect(await attempt()).toMatchObject({ failure_code: 'stripe_observation_unrecorded' });
        } finally {
          if (interrupted) await db.raw('DROP TRIGGER interrupt_legacy_observation ON payment_webhook_events; DROP FUNCTION interrupt_legacy_observation()');
        }
        expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
        if (scenario !== 'provider error' && scenario !== 'lost page') {
          expect(await (await worker()).reconcileAttempt(attemptId, true)).toMatchObject({ status: 'unresolved', recoveryPending: true });
          expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
        }
        expect(await attempt()).toMatchObject({ ...unmarked, status: 'processing', payment_intent_id: null });
        if (scenario === 'later-page conflict') {
          const history = await db('payment_webhook_events').where({ tenant, invoice_id: invoiceId, event_type: 'psa.autopay.history_read' });
          expect(history.flatMap((row) => row.event_data.payment_intent_ids)).toEqual([observed.id, 'pi_legacy_competing']);
        }
        expect(directPayment.charge).not.toHaveBeenCalled();
      },
    );

    it.each(['live reader', 'bound intent', 'submission marker', 'signed delivery'] as const)(
      'T022 legacy recovery rejects stale absence after a concurrent %s',
      async (scenario) => {
        const { tenant, invoiceId, service, attemptId, attempt, attempts, unmarked, worker, list, evidence } = await interruptedLegacyAutopay(true, 45_000);
        const observed = evidence('pi_legacy_concurrent');
        let entered!: () => void;
        let release!: () => void;
        const enteredHistory = new Promise<void>((resolve) => { entered = resolve; });
        const releaseHistory = new Promise<void>((resolve) => { release = resolve; });
        list.mockImplementationOnce(async () => {
          entered();
          await releaseHistory;
          return { has_more: false, data: scenario === 'live reader' ? [observed] : [] };
        });
        const reader = (await worker()).reconcileAttempt(attemptId, true);
        await enteredHistory;
        try {
          if (scenario === 'live reader') {
            expect(await (await worker()).reconcileAttempt(attemptId, true)).toMatchObject({ status: 'unresolved', recoveryPending: true });
          } else if (scenario === 'bound intent') {
            await attempts().update({ payment_intent_id: observed.id });
          } else if (scenario === 'submission marker') {
            await attempts().update({ submission_pending: false });
          } else {
            await legacyAutopayDelivery(tenant, 'payment_intent.succeeded', observed).deliver();
          }
        } finally {
          release();
          await reader;
        }
        expect(await attempt()).toMatchObject({
          ...unmarked, status: scenario === 'live reader' ? 'succeeded' : 'processing',
          payment_intent_id: scenario === 'live reader' || scenario === 'bound intent' ? observed.id : null,
          ...(scenario === 'submission marker' && { submission_pending: false }),
        });
        expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
        expect(directPayment.charge).not.toHaveBeenCalled();
      },
    );

    it.each(['known while held', 'unmarked while held', 'unmarked after release', 'partial excess after release'] as const)(
      'T022 legacy gross settlement restores excess credit (%s)', async (scenario) => {
        const late = scenario.endsWith('after release');
        const amount = scenario === 'partial excess after release' ? 48_000 : 50_000;
        const { tenant, invoiceId, invoice, creditId, remoteConnectionId, attemptId, attempt, attempts,
          worker, list, retrieve, evidence, service, unmarked } = await interruptedLegacyAutopay(late, amount);
        const intent = evidence('pi_legacy_gross');
        if (scenario === 'known while held') await attempts().update({ payment_intent_id: intent.id });
        if (scenario !== 'known while held') list.mockResolvedValue({ has_more: false, data: [intent] });
        retrieve.mockResolvedValue(intent);
        const delivery = legacyAutopayDelivery(tenant, 'payment_intent.succeeded', intent);

        // Exercise both the signed delivery and scheduled recovery of a receipt
        // already committed when its original handler was interrupted.
        if (scenario === 'known while held') {
          const inserted = await db('payment_webhook_events').insert({
            tenant, invoice_id: invoiceId, provider_type: 'stripe',
            external_event_id: delivery.eventId, event_type: 'payment_intent.succeeded',
            event_data: { data: { object: intent } }, processed: false, processing_status: 'processing',
          }).returning('event_id');
          expect(inserted).toHaveLength(1);
        } else if (scenario === 'unmarked while held') {
          list.mockRejectedValueOnce(new Error('Stripe delivery lookup interrupted'))
            .mockRejectedValueOnce(new Error('Stripe worker lookup interrupted'));
          await delivery.deliver();
          await makeEngine().runTenantSync(tenant);
          expect(await attempt()).toMatchObject({ status: 'processing' });
          expect(await db('credit_allocations').where({ tenant, invoice_id: invoiceId })).toHaveLength(0);
        } else {
          await delivery.deliver();
        }

        for (let iteration = 0; iteration < 3; iteration++) {
          host.clock.advance(3_600_000);
          await makeEngine().runTenantSync(tenant);
          expect(await (await worker()).reconcileAttempt(attemptId, true)).toMatchObject({ status: 'succeeded' });
          await delivery.deliver();
        }
        const credits = () => db('credit_allocations').where({ tenant, invoice_id: invoiceId });
        const remainingCredit = () => db('credit_tracking').where({ tenant, credit_id: creditId }).first('remaining_amount');
        const retained = 50_000 - amount;
        expect((await db('invoice_payments').where({ tenant, invoice_id: invoiceId })).map((row) => Number(row.amount))).toEqual([amount]);
        expect((await credits()).map((row) => Number(row.amount))).toEqual(retained ? [retained] : []);
        expect(Number((await remainingCredit()).remaining_amount)).toBe(5_000 - retained);
        expect(await invoice.clone().first()).toMatchObject({ status: 'paid', credit_applied: retained });
        expect(await attempt()).toMatchObject({ ...unmarked, status: 'succeeded', payment_intent_id: intent.id });
        expect(await readRequests(remoteConnectionId)).toHaveLength(0);
        expect(await db('algapay_command_outbox').where({ tenant }).first()).toMatchObject({ status: 'cancelled' });
        expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
        expect(directPayment.charge).not.toHaveBeenCalled();
        const reversals = await db('transactions').where({ tenant, invoice_id: invoiceId, type: 'credit_adjustment' });
        expect(reversals.map((row) => Number(row.amount))).toEqual(late ? [5_000 - retained] : []);
        const applications = await db('transactions').where({ tenant, invoice_id: invoiceId, type: 'credit_application' });
        expect(applications).toHaveLength(late ? 1 : 0);

        if (retained) {
          const { reverseCreditApplicationsForInvoice } = await import('@alga-psa/billing/lib/creditReversal');
          const reverse = () => db.transaction(async (trx) => {
            await trx('invoices').where({ tenant, invoice_id: invoiceId }).forUpdate().first();
            return reverseCreditApplicationsForInvoice(trx, tenant, invoiceId, null, 'invoice_voided');
          });
          expect(await reverse()).toMatchObject({ totalRestored: retained });
          expect(await reverse()).toMatchObject({ totalRestored: 0 });
          expect(Number((await remainingCredit()).remaining_amount)).toBe(5_000);
        }
      },
    );

    it.each(['canceled', 'requires_payment_method', 'processing', 'conflicting intent', 'positive receipt', 'prior success'] as const)(
      'T022 held legacy bound intent resolves only verified zero-received failure (%s)', async (scenario) => {
        const { tenant, invoiceId, invoice, creditId, remoteConnectionId, attemptId, attempt, attempts,
          worker, list, retrieve, evidence, service, unmarked } = await interruptedLegacyAutopay(false);
        const initial = evidence('pi_legacy_initial');
        const declined = { ...initial, status: 'requires_payment_method', amount_received: 0, payment_method: null,
          last_payment_error: { code: 'card_declined', payment_method: { id: initial.payment_method } } };
        const intent = { ...declined,
          status: scenario === 'canceled' || scenario === 'processing' ? scenario : declined.status,
          amount_received: scenario === 'positive receipt' ? 100 : 0 };
        await attempts().update({ payment_intent_id: initial.id });
        list.mockResolvedValue({ has_more: false, data: scenario === 'conflicting intent'
          ? [intent, { ...declined, id: 'pi_legacy_conflict' }] : [intent] });
        retrieve.mockResolvedValue(intent);

        expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
        if (scenario === 'prior success') {
          await legacyAutopayDelivery(tenant, 'payment_intent.succeeded', initial).deliver();
        } else if (scenario !== 'canceled') {
          await legacyAutopayDelivery(tenant, 'payment_intent.payment_failed', declined).deliver();
        }
        if (scenario === 'requires_payment_method') {
          // Stripe can send a second signed event for the same failure.
          await legacyAutopayDelivery(tenant, 'payment_intent.payment_failed', declined).deliver();
        }
        const allocations = () => db('credit_allocations').where({ tenant, invoice_id: invoiceId });
        expect(await allocations()).toHaveLength(0);
        expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
        const resolved = scenario === 'canceled' || scenario === 'requires_payment_method';
        for (let iteration = 0; iteration < 3; iteration++) {
          host.clock.advance(3_600_000);
          await makeEngine().runTenantSync(tenant);
          const fresh = await worker();
          expect(await fresh.reconcileAttempt(attemptId, true)).toMatchObject(resolved
            ? { status: 'failed', retryAt: null }
            : { status: 'unresolved', recoveryPending: true });
          await fresh.finishAutopayWithFallback(invoiceId, attemptId, 'payment_failed');
        }

        expect(await attempts()).toHaveLength(1);
        expect(await attempt()).toMatchObject({ ...unmarked, payment_intent_id: initial.id,
          status: resolved ? 'failed' : 'processing' });
        expect((await allocations()).map((row) => Number(row.amount))).toEqual(resolved ? [5_000] : []);
        expect(Number((await invoice.clone().first()).credit_applied)).toBe(resolved ? 5_000 : 0);
        expect(Number((await db('credit_tracking').where({ tenant, credit_id: creditId }).first()).remaining_amount))
          .toBe(resolved ? 0 : 5_000);
        expect(await db('algapay_command_outbox').where({ tenant }).first()).toMatchObject({
          status: resolved ? 'cancelled' : 'held_for_credit',
        });
        expect(await db('invoice_payments').where({ tenant, invoice_id: invoiceId })).toHaveLength(0);
        expect(await readRequests(remoteConnectionId)).toHaveLength(0);
        expect(directPayment.charge).not.toHaveBeenCalled();
        if (resolved) {
          await legacyAutopayDelivery(tenant, 'payment_intent.payment_failed', declined).deliver();
          expect(vi.mocked(publishWorkflowEvent).mock.calls.map(([event]) => event)
            .filter((event) => event.eventType === 'PAYMENT_FAILED' && event.ctx.tenantId === tenant)).toHaveLength(0);
          await expect((await worker()).createRetryAttempt(attemptId, new Date().toISOString())).rejects.toThrow(/retry/);
          await expectLegacyCheckout(tenant, invoiceId, service, 45_000);
        } else {
          expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
        }
      },
    );

    it.each([
      'succeeded', 'canceled', 'requires_payment_method', 'reassigned customer', 'wrong method',
      'wrong intent', 'processing', 'incomplete', 'unreadable', 'reassigned during failure lookup',
      'reassigned during success lookup', 'account changed during lookup',
    ] as const)('T022 parked card preserves bound legacy intent recovery after rollback (%s)', async (scenario) => {
      const intentId = 'pi_legacy_parked_card';
      const { tenant, invoiceId, invoice, creditId, remoteConnectionId, attemptId, attempt, attempts,
        worker, list, retrieve, customer, evidence, service, unmarked, savedCard } =
        await interruptedLegacyAutopay(false, 50_000, { parkCard: true, boundIntentId: intentId });
      const initial = evidence(intentId);
      const settled = scenario === 'succeeded';
      const unpaid = scenario === 'canceled' || scenario === 'requires_payment_method';
      const intent = settled || scenario === 'reassigned during success lookup' ? initial : {
        ...initial, status: scenario === 'requires_payment_method' || scenario === 'processing' ? scenario : 'canceled',
        amount_received: scenario === 'incomplete' ? undefined : 0,
        id: scenario === 'wrong intent' ? 'pi_different' : initial.id,
        payment_method: scenario === 'wrong method' ? 'pm_different' : initial.payment_method,
      };
      if (scenario === 'reassigned customer') {
        await savedCard().update({ external_customer_id: 'cus_reassigned', updated_at: db.fn.now() });
        customer.mockResolvedValue({ id: 'cus_reassigned', created: 1 });
      }
      retrieve.mockImplementation(async () => {
        if (scenario === 'unreadable') throw new Error('Synthetic Stripe read failed');
        if (scenario === 'account changed during lookup') {
          directPayment.autopayScope.mockResolvedValue('different-account-scope');
        }
        if (scenario.startsWith('reassigned during')) {
          await savedCard().update({ external_customer_id: 'cus_reassigned', updated_at: db.fn.now() });
          customer.mockResolvedValue({ id: 'cus_reassigned', created: 1 });
        }
        return intent;
      });

      expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
      expect(await (await worker()).listAutopayReconcileWork())
        .toContainEqual({ invoiceId, hasOpenAttempt: true, resumeProtectedAttempt: true });
      for (let iteration = 0; iteration < 3; iteration++) {
        const fresh = await worker();
        expect(await fresh.reconcileAttempt(attemptId, true)).toMatchObject(settled ? { status: 'succeeded' }
          : unpaid ? { status: 'failed', retryAt: null } : { status: 'unresolved', recoveryPending: true });
        if (!settled) await fresh.finishAutopayWithFallback(invoiceId, attemptId, 'payment_failed');
        host.clock.advance(3_600_000);
        await makeEngine().runTenantSync(tenant);
      }

      expect(retrieve).toHaveBeenCalledWith(intentId);
      expect(list).toHaveBeenCalledWith(expect.objectContaining({
        customer: scenario === 'reassigned customer' ? 'cus_reassigned' : initial.customer,
      }));
      if (settled || unpaid) {
        expect(retrieve).toHaveBeenCalledTimes(1);
        const delivered = legacyAutopayDelivery(tenant, settled ? 'payment_intent.succeeded' : 'payment_intent.payment_failed', intent);
        await delivered.deliver();
        await delivered.deliver();
      }

      expect(await attempts()).toHaveLength(1);
      expect(await attempt()).toMatchObject({ ...unmarked, payment_intent_id: intentId,
        status: settled ? 'succeeded' : unpaid ? 'failed' : 'processing' });
      const allocations = await db('credit_allocations').where({ tenant, invoice_id: invoiceId });
      expect(allocations.map((row) => Number(row.amount))).toEqual(unpaid ? [5_000] : []);
      const persistedInvoice = await invoice.clone().first();
      expect(Number(persistedInvoice.credit_applied)).toBe(unpaid ? 5_000 : 0);
      expect(Number(persistedInvoice.total_amount)).toBe(50_000);
      expect(Number((await db('credit_tracking').where({ tenant, credit_id: creditId }).first()).remaining_amount))
        .toBe(unpaid ? 0 : 5_000);
      const payments = await db('invoice_payments').where({ tenant, invoice_id: invoiceId });
      expect(payments).toEqual(settled ? [expect.objectContaining({
        reference_number: intentId, payment_method: 'stripe', status: 'completed',
      })] : []);
      expect(payments.map((row) => Number(row.amount))).toEqual(settled ? [50_000] : []);
      expect(Number(persistedInvoice.total_amount) - Number(persistedInvoice.credit_applied)
        - payments.reduce((sum, row) => sum + Number(row.amount), 0)).toBe(settled ? 0 : unpaid ? 45_000 : 50_000);
      if (settled) expect(persistedInvoice.status).toBe('paid');
      expect(await db('transactions').where({ tenant, invoice_id: invoiceId, type: 'payment' })).toHaveLength(settled ? 1 : 0);
      expect(await readRequests(remoteConnectionId)).toHaveLength(0);
      expect(await db('algapay_command_outbox').where({ tenant }).first()).toMatchObject({
        status: settled || unpaid ? 'cancelled' : 'held_for_credit',
      });
      expect(directPayment.charge).not.toHaveBeenCalled();
      expect(await savedCard().first()).toMatchObject({ status: 'requires_update' });
      if (unpaid) {
        await expect((await worker()).createRetryAttempt(attemptId, new Date().toISOString())).rejects.toThrow(/retry/);
        await expectLegacyCheckout(tenant, invoiceId, service, 45_000);
        expect(await service.getOrCreatePaymentLink(invoiceId)).toMatchObject({ externalLinkId: 'cs_legacy_absent' });
        expect(directPayment.reserveLink).toHaveBeenCalledTimes(1);
      } else {
        expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
        expect(directPayment.reserveLink).not.toHaveBeenCalled();
      }

      if (scenario === 'processing' || scenario === 'incomplete' || scenario === 'unreadable') {
        retrieve.mockResolvedValue({ ...initial, status: 'canceled', amount_received: 0 });
        const fresh = await worker();
        expect(await fresh.reconcileAttempt(attemptId, true)).toMatchObject({ status: 'failed', retryAt: null });
        await fresh.finishAutopayWithFallback(invoiceId, attemptId, 'payment_failed');
        host.clock.advance(3_600_000);
        await makeEngine().runTenantSync(tenant);
        expect((await db('credit_allocations').where({ tenant, invoice_id: invoiceId })).map((row) => Number(row.amount)))
          .toEqual([5_000]);
        await expectLegacyCheckout(tenant, invoiceId, service, 45_000);
      }
    });

    it.each([
      'succeeded', 'reassigned customer', 'changed method', 'unavailable', 'inconclusive',
      'conflicting intent', 'customer changed during lookup', 'account changed during lookup',
    ] as const)('T022 parked card preserves unbound legacy intent recovery after rollback (%s)', async (scenario) => {
      const { tenant, invoiceId, invoice, creditId, remoteConnectionId, attemptId, attempt, attempts,
        worker, list, retrieve, customer, evidence, service, unmarked, savedCard } =
        await interruptedLegacyAutopay(false, 50_000, { parkCard: true, rollbackFlag: false });
      const intent = evidence('pi_legacy_unbound_parked');
      const delivery = legacyAutopayDelivery(tenant, 'payment_intent.succeeded', intent);
      // Retain the signed receipt while Stripe is unavailable. The receipt
      // alone must leave the original attempt and invoice held.
      retrieve.mockRejectedValue(new Error('Synthetic Stripe read failed'));
      await delivery.deliver();
      expect(await attempt()).toMatchObject({ ...unmarked, status: 'processing', payment_intent_id: null });
      expect(await db('payment_webhook_events').where({ tenant, external_event_id: delivery.eventId }).first())
        .toMatchObject({ processed: true, event_data: { data: { object: { id: intent.id } } } });
      expect(await db('invoice_payments').where({ tenant, invoice_id: invoiceId })).toHaveLength(0);
      expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
      featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);

      async function reassignCustomer() {
        await savedCard().update({ external_customer_id: 'cus_reassigned', updated_at: db.fn.now() });
        customer.mockResolvedValue({ id: 'cus_reassigned', created: 1 });
      }
      if (scenario === 'reassigned customer') await reassignCustomer();
      if (scenario === 'changed method') {
        await savedCard().update({ external_payment_method_id: 'pm_replaced', updated_at: db.fn.now() });
      }
      if (scenario === 'conflicting intent') {
        list.mockResolvedValue({ has_more: false, data: [{ ...intent, id: 'pi_conflicting_unbound_parked' }] });
      }
      list.mockClear();
      retrieve.mockClear();
      retrieve.mockImplementation(async () => {
        if (scenario === 'unavailable') throw new Error('Synthetic Stripe read failed');
        if (scenario === 'inconclusive') return { ...intent, status: 'processing', amount_received: 0 };
        if (scenario === 'customer changed during lookup') await reassignCustomer();
        if (scenario === 'account changed during lookup') directPayment.autopayScope.mockResolvedValue('different-account-scope');
        return intent;
      });

      const settled = scenario === 'succeeded';
      const fresh = await worker();
      expect(await fresh.listAutopayReconcileWork())
        .toContainEqual({ invoiceId, hasOpenAttempt: true, resumeProtectedAttempt: true });
      expect(await fresh.reconcileAttempt(attemptId, true)).toMatchObject(settled
        ? { status: 'succeeded' } : { status: 'unresolved', recoveryPending: true });
      expect(list).toHaveBeenCalledWith(expect.objectContaining({
        customer: scenario === 'reassigned customer' ? 'cus_reassigned' : intent.customer,
      }));
      if (scenario === 'conflicting intent' || scenario === 'reassigned customer' || scenario === 'changed method') {
        expect(retrieve).not.toHaveBeenCalled();
      } else {
        expect(retrieve).toHaveBeenCalledWith(intent.id);
      }

      for (let replay = 0; replay < 2; replay++) {
        host.clock.advance(3_600_000);
        await makeEngine().runTenantSync(tenant);
        await delivery.deliver();
        expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
      }
      expect(await attempts()).toHaveLength(1);
      expect(await attempt()).toMatchObject({ ...unmarked, status: settled ? 'succeeded' : 'processing',
        payment_intent_id: settled ? intent.id : null });
      const payments = await db('invoice_payments').where({ tenant, invoice_id: invoiceId });
      const paid = settled ? 50_000 : 0;
      expect(payments).toEqual(settled ? [expect.objectContaining({
        reference_number: intent.id, payment_method: 'stripe', status: 'completed',
      })] : []);
      expect(payments.map((payment) => Number(payment.amount))).toEqual(settled ? [paid] : []);
      expect(await db('transactions').where({ tenant, invoice_id: invoiceId, type: 'payment' })).toHaveLength(settled ? 1 : 0);
      expect(await db('credit_allocations').where({ tenant, invoice_id: invoiceId })).toHaveLength(0);
      expect(Number((await db('credit_tracking').where({ tenant, credit_id: creditId }).first()).remaining_amount)).toBe(5_000);
      const persistedInvoice = await invoice.clone().first();
      expect(Number(persistedInvoice.credit_applied)).toBe(0);
      expect(Number(persistedInvoice.total_amount) - paid).toBe(settled ? 0 : 50_000);
      if (settled) expect(persistedInvoice.status).toBe('paid');
      expect(await db('algapay_command_outbox').where({ tenant }).first()).toMatchObject({
        status: settled ? 'cancelled' : 'held_for_credit',
      });
      expect(await readRequests(remoteConnectionId)).toHaveLength(0);
      expect(directPayment.charge).not.toHaveBeenCalled();
      expect(directPayment.createLink).not.toHaveBeenCalled();
      expect(directPayment.reserveLink).not.toHaveBeenCalled();
    });

    async function interruptDirectAutopay() {
      const fixture = await recoveredCheckoutFixture();
      const { tenant, autopay, attemptId } = fixture;
      directPayment.charge.mockRejectedValueOnce(new Error('Stripe submission response interrupted'));
      expect(await autopay.executeAttempt(attemptId)).toMatchObject({ status: 'processing' });
      const request = directPayment.charge.mock.calls[0][0];
      expect(request.amount).toBe(45_000);
      const attempt = () => db('invoice_autopay_attempts').where({ tenant, attempt_id: attemptId }).first();
      const reservation = (await attempt()).submission_reservation;
      const { StripePaymentProvider } = await import('../../../../ee/server/src/lib/payments/StripePaymentProvider');
      const adapter = new StripePaymentProvider(tenant);
      const list = vi.fn(async (_query: { starting_after?: string }) => ({ has_more: false, data: [] as unknown[] }));
      const retrieve = vi.fn();
      Object.assign(adapter, {
        getAutopayProviderScope: async () => reservation.providerScope,
        stripe: { paymentIntents: { list, retrieve } },
      });
      directPayment.observeReservedIntent.mockImplementation(adapter.observeReservedAutopayIntent.bind(adapter));
      const { AutopayService } = await import('../../../../ee/server/src/lib/payments/AutopayService');
      return { ...fixture, request, attempt, reservation, list, retrieve, worker: () => AutopayService.create(tenant) };
    }

    it.each(['both intents in history', 'second intent only in webhook', 'exact webhook with competing intent', 'exact settlement'] as const)(
      'T022 preserves legitimate Stripe webhook posting with %s',
      async (scenario) => {
        const { tenant, invoiceId, service, attemptId, attempt, request, reservation, list, retrieve, worker } =
          await interruptDirectAutopay();
        const exact = scenario === 'exact settlement';
        const first = { ...autopayIntentEvidence(tenant, request, 'pi_first_charge'),
          status: 'processing', amount_received: 0, payment_method: 'pm_conflict' };
        const amount = exact || scenario === 'exact webhook with competing intent' ? 45_000 : 15_000;
        const settled = { ...autopayIntentEvidence(tenant, request, 'pi_webhook_charge'), amount, amount_received: amount };
        if (!exact) {
          list.mockResolvedValueOnce({ has_more: false, data: scenario === 'second intent only in webhook' ? [first] : [first, settled] });
          expect(await (await worker()).reconcileAttempt(attemptId)).toMatchObject({ status: 'unresolved' });
        }
        featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
        vi.setSystemTime(new Date(Date.parse(reservation.reservedAt) + 73 * 3_600_000));
        if (!exact) expect(await (await worker()).reconcileAttempt(attemptId, true)).toMatchObject({ status: 'unresolved' });
        const event = {
          eventId: 'evt_autopay_settlement', eventType: 'payment_intent.succeeded', provider: 'stripe',
          payload: { data: { object: settled } }, invoiceId, paymentIntentId: settled.id, autopayAttemptId: attemptId,
          amount, currency: request.currency, status: 'succeeded' as const,
        };
        expect(await service.processWebhookEvent(event)).toMatchObject({ success: true, paymentRecorded: true });
        expect(await service.processWebhookEvent(event)).toMatchObject({ success: true, paymentRecorded: false });
        expect(await attempt()).toMatchObject({
          status: exact ? 'succeeded' : 'processing', payment_intent_id: exact ? settled.id : null,
        });
        await expectCheckoutLedger(tenant, invoiceId, [amount]);
        expect(await db('transactions').where({ tenant, invoice_id: invoiceId, type: 'payment' })).toHaveLength(1);
        if (!exact) {
          const sessionId = 'cs_premature_checkout';
          const url = 'https://checkout.stripe.com/premature';
          directPayment.reserveLink.mockResolvedValue({ id: sessionId, status: 'open', url });
          directPayment.linkStatus.mockResolvedValue(openCheckout(tenant, invoiceId, sessionId, 30_000, url));
          retrieve.mockClear();
          const restarted = await worker();
          expect(await restarted.reconcileAttempt(attemptId, true)).toMatchObject({ status: 'unresolved' });
          expect(retrieve).not.toHaveBeenCalled();
          await expect(restarted.createRetryAttempt(attemptId, new Date().toISOString())).rejects.toThrow(/unresolved/);
        }
        expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
        expect(directPayment.reserveLink).not.toHaveBeenCalled();
        expect(directPayment.charge).toHaveBeenCalledExactlyOnceWith(request);
      },
    );

    it.each(['conflicting method', 'stale exact decline', 'decline only in webhook', 'confirmed decline'] as const)(
      'T022 reconciles a protected Stripe failure webhook with %s',
      async (scenario) => {
        const { tenant, invoiceId, service, attemptId, attempt, request, reservation, list, retrieve, worker } =
          await interruptDirectAutopay();
        const confirmed = scenario === 'confirmed decline';
        const onlyWebhook = scenario === 'decline only in webhook';
        const method = scenario === 'conflicting method' ? 'pm_conflict' : request.paymentMethodId;
        const processing = { ...autopayIntentEvidence(tenant, request, 'pi_webhook_decline'),
          status: 'processing', amount_received: 0, payment_method: method };
        const declined = { ...processing, status: 'requires_payment_method', payment_method: null,
          last_payment_error: { payment_method: { id: method }, code: 'card_declined', decline_code: 'incorrect_number' } };
        if (!onlyWebhook) {
          list.mockResolvedValueOnce({ has_more: false, data: [processing] });
          expect(await (await worker()).reconcileAttempt(attemptId)).toMatchObject({ status: 'unresolved' });
        }
        featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
        vi.setSystemTime(new Date(Date.parse(reservation.reservedAt) + 73 * 3_600_000));
        if (!onlyWebhook) {
          retrieve.mockResolvedValue(processing);
          expect(await (await worker()).reconcileAttempt(attemptId, true)).toMatchObject({ status: 'unresolved' });
        }
        if (confirmed) retrieve.mockResolvedValue(declined);
        retrieve.mockClear();
        const event = {
          eventId: 'evt_autopay_decline', eventType: 'payment_intent.payment_failed', provider: 'stripe',
          payload: { data: { object: declined } }, invoiceId, paymentIntentId: declined.id, autopayAttemptId: attemptId,
          amount: declined.amount, currency: request.currency, status: 'failed' as const,
        };
        expect(await service.processWebhookEvent(event)).toMatchObject({ success: true, paymentRecorded: false });
        expect(await service.processWebhookEvent(event)).toMatchObject({ success: true, paymentRecorded: false });
        expect(await attempt()).toMatchObject({ status: confirmed ? 'failed' : 'processing' });
        if (scenario !== 'conflicting method') expect(retrieve).toHaveBeenCalledExactlyOnceWith(declined.id);
        const sessionId = 'cs_after_autopay_decline';
        const url = 'https://checkout.stripe.com/after-autopay-decline';
        directPayment.reserveLink.mockResolvedValue({ id: sessionId, status: 'open', url });
        directPayment.linkStatus.mockResolvedValue(openCheckout(tenant, invoiceId, sessionId, 45_000, url));
        const restarted = await worker();
        if (!confirmed) {
          expect(await restarted.reconcileAttempt(attemptId, true)).toMatchObject({ status: 'unresolved' });
          await expect(restarted.createRetryAttempt(attemptId, new Date().toISOString())).rejects.toThrow(/unresolved/);
          expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
          expect(directPayment.reserveLink).not.toHaveBeenCalled();
        }
        if (onlyWebhook) {
          // The signed delivery supplied the only durable reference. A later
          // exact read can resolve it even when the history search stays empty.
          retrieve.mockResolvedValue(declined);
          expect(await restarted.reconcileAttempt(attemptId, true)).toMatchObject({ status: 'failed' });
        }
        if (confirmed || onlyWebhook) {
          expect(await service.getOrCreatePaymentLink(invoiceId)).toMatchObject({ externalLinkId: sessionId });
          expect(directPayment.reserveLink).toHaveBeenCalledTimes(1);
        }
        expect(directPayment.charge).toHaveBeenCalledExactlyOnceWith(request);
        await expectCheckoutLedger(tenant, invoiceId, []);
      },
    );

    it.each([
      { conflict: 'payment method', resolution: 'cancelled with a confirmed partial payment' },
      { conflict: 'amount', resolution: 'succeeded' },
      { conflict: 'customer', resolution: 'succeeded' },
    ])('T022 preserves Stripe autopay history with a conflicting $conflict until $resolution', async ({
      conflict, resolution,
    }) => {
      const { tenant, invoiceId, service, attemptId, attempt, request, reservation, list, retrieve, worker } =
        await interruptDirectAutopay();
      const exact = autopayIntentEvidence(tenant, request, 'pi_conflicting_autopay');
      const observed = conflict === 'payment method'
        ? { ...exact, status: 'processing', amount_received: 0, payment_method: 'pm_conflicting' }
        : conflict === 'amount'
          ? { ...exact, amount: 15_000, amount_received: 15_000 }
          : { ...exact, customer: 'cus_conflicting' };
      const receipts = () => db('payment_webhook_events').where({
        tenant, invoice_id: invoiceId, event_type: 'psa.autopay.history_read',
      });
      list.mockResolvedValueOnce({ has_more: false, data: [observed] });
      expect(await (await worker()).reconcileAttempt(attemptId)).toMatchObject({ status: 'unresolved' });
      const [retained] = await receipts();
      expect.soft(retained).toMatchObject({ event_data: { payment_intent_ids: [observed.id] } });
      await expectCheckoutLedger(tenant, invoiceId, []);

      featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
      retrieve.mockResolvedValue(observed);
      // Within Stripe's replay window, an empty search must still use the
      // retained reference and leave the original submission alone.
      expect(await (await worker()).reconcileAttempt(attemptId)).toMatchObject({ status: 'unresolved' });
      expect(directPayment.charge).toHaveBeenCalledExactlyOnceWith(request);

      vi.setSystemTime(new Date(Date.parse(reservation.reservedAt) + 73 * 3_600_000));
      const sessionId = 'cs_after_conflicting_autopay';
      const url = 'https://checkout.stripe.com/after-conflicting-autopay';
      directPayment.reserveLink.mockResolvedValue({ id: sessionId, status: 'open', url });
      directPayment.linkStatus.mockResolvedValue(openCheckout(tenant, invoiceId, sessionId, 30_000, url));
      for (let retry = 0; retry < 2; retry++) {
        const restarted = await worker();
        expect.soft(await restarted.reconcileAttempt(attemptId, true)).toMatchObject({ status: 'unresolved' });
        expect.soft(await attempt()).toMatchObject({ status: 'processing', payment_intent_id: null });
        expect.soft(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
        await expect(restarted.createRetryAttempt(attemptId, new Date().toISOString())).rejects.toThrow();
      }
      expect(directPayment.reserveLink).not.toHaveBeenCalled();
      expect(directPayment.expireLink).not.toHaveBeenCalled();
      expect(list).toHaveBeenCalledTimes(4);
      expect(retrieve.mock.calls).toEqual([[observed.id], [observed.id], [observed.id]]);
      await expectCheckoutLedger(tenant, invoiceId, []);
      expect(await receipts().where({ event_id: retained.event_id }).first()).toEqual(retained);

      const settled = resolution === 'succeeded';
      if (!settled) {
        const { externalLinkId } = await seedCheckout(tenant, invoiceId);
        await postCheckout(tenant, invoiceId, externalLinkId, 'pi_confirmed_partial_after_conflict', 15_000);
        expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
      }
      retrieve.mockResolvedValue(settled ? exact : {
        ...exact, status: 'canceled', amount_received: 0,
        last_payment_error: { code: 'card_declined', decline_code: 'incorrect_number' },
      });
      const result = settled ? { status: 'succeeded' } : { status: 'failed', retryAt: null };
      expect(await (await worker()).reconcileAttempt(attemptId, true)).toMatchObject(result);
      expect(await (await worker()).reconcileAttempt(attemptId, true)).toMatchObject(result);
      expect(await attempt()).toMatchObject({ status: result.status, payment_intent_id: observed.id });
      await expectCheckoutLedger(tenant, invoiceId, settled ? [45_000] : [15_000]);
      expect(await db('invoice_payments').where({ tenant, invoice_id: invoiceId }).pluck('reference_number'))
        .toEqual([settled ? observed.id : 'pi_confirmed_partial_after_conflict']);
      expect(await db('transactions').where({ tenant, invoice_id: invoiceId, type: 'payment' })).toHaveLength(1);
      if (settled) {
        expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
        expect(directPayment.reserveLink).not.toHaveBeenCalled();
      } else {
        expect(await service.getOrCreatePaymentLink(invoiceId)).toMatchObject({ externalLinkId: sessionId });
        expect(await service.getOrCreatePaymentLink(invoiceId)).toMatchObject({ externalLinkId: sessionId });
        expect(directPayment.reserveLink).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            line_items: [expect.objectContaining({ price_data: expect.objectContaining({ unit_amount: 30_000 }) })],
          }),
          expect.any(String), false, expect.any(Function),
        );
      }
      expect(directPayment.charge).toHaveBeenCalledExactlyOnceWith(request);
      expect(await db('invoice_autopay_attempts').where({ tenant, invoice_id: invoiceId })).toHaveLength(1);
      expect(await db('credit_allocations').where({ tenant, invoice_id: invoiceId })).toHaveLength(1);
    });

    it('T022 keeps a Stripe success held when the same reference has a conflicting ledger amount', async () => {
      const { tenant, invoiceId, service, attemptId, attempt, request, reservation, list, retrieve, worker } =
        await interruptDirectAutopay();
      const exact = autopayIntentEvidence(tenant, request, 'pi_autopay_conflicting_ledger');
      const observed = { ...exact, amount: 15_000, amount_received: 15_000 };
      list.mockResolvedValueOnce({ has_more: false, data: [observed] });
      expect(await (await worker()).reconcileAttempt(attemptId)).toMatchObject({ status: 'unresolved' });
      const { externalLinkId } = await seedCheckout(tenant, invoiceId);
      await postCheckout(tenant, invoiceId, externalLinkId, exact.id, observed.amount);

      featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
      vi.setSystemTime(new Date(Date.parse(reservation.reservedAt) + 73 * 3_600_000));
      retrieve.mockResolvedValue(exact);
      for (let retry = 0; retry < 2; retry++) {
        const restarted = await worker();
        expect(await restarted.reconcileAttempt(attemptId, true)).toMatchObject({ status: 'unresolved' });
        expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
        await expect(restarted.createRetryAttempt(attemptId, new Date().toISOString())).rejects.toThrow(/unresolved/);
      }
      expect(retrieve.mock.calls).toEqual([[exact.id], [exact.id]]);
      expect(await attempt()).toMatchObject({ status: 'processing', payment_intent_id: exact.id });
      await expectCheckoutLedger(tenant, invoiceId, [15_000]);
      expect(await db('transactions').where({ tenant, invoice_id: invoiceId, type: 'payment' })).toHaveLength(1);
      expect(directPayment.charge).toHaveBeenCalledExactlyOnceWith(request);
      expect(directPayment.reserveLink).not.toHaveBeenCalled();
    });

    it.each(['pagination', 'fallback receipt', 'independent attempt hold'] as const)(
      'T022 retains conflicting autopay evidence through %s',
      async (scenario) => {
        const { tenant, invoiceId, service, attemptId, attempt, request, reservation, list, retrieve, worker } =
          await interruptDirectAutopay();
        const first = { ...autopayIntentEvidence(tenant, request, 'pi_conflicting_page'),
          status: 'processing', amount_received: 0, payment_method: 'pm_wrong' };
        const second = { ...autopayIntentEvidence(tenant, request, 'pi_conflicting_same_page'),
          amount: 15_000, amount_received: 15_000 };
        const third = { ...autopayIntentEvidence(tenant, request, 'pi_conflicting_next_page'), currency: 'eur' };
        const receipts = () => db('payment_webhook_events').where({
          tenant, invoice_id: invoiceId, event_type: 'psa.autopay.history_read',
        });
        const failsAll = scenario === 'independent attempt hold';
        const paginated = scenario === 'pagination';
        list.mockResolvedValueOnce({ has_more: paginated, data: [first, second] });
        if (paginated) {
          list.mockImplementationOnce(async ({ starting_after }) => {
            expect(starting_after).toBe(second.id);
            expect(await receipts().first()).toMatchObject({
              processed: false, event_data: { payment_intent_ids: [first.id, second.id] },
            });
            return { has_more: false, data: [third] };
          });
        } else {
          await db.raw(`
            CREATE FUNCTION reject_conflicting_autopay_evidence() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN RAISE EXCEPTION 'T022 conflicting autopay receipt write interrupted'; END; $$;
            CREATE TRIGGER reject_conflicting_autopay_evidence BEFORE UPDATE ON payment_webhook_events
            FOR EACH ROW WHEN (NEW.event_type = 'psa.autopay.history_read' AND
              (OLD.event_data->>'stripe_observation_repeatable_read' = 'true' AND
                NEW.event_data->>'stripe_observation_repeatable_read' IS NULL
                ${failsAll ? "OR NEW.processing_status = 'failed'" : ''}))
            EXECUTE FUNCTION reject_conflicting_autopay_evidence();
            ${failsAll ? `CREATE TRIGGER reject_conflicting_autopay_fallback BEFORE INSERT ON payment_webhook_events
            FOR EACH ROW WHEN (NEW.event_type = 'psa.autopay.history_read' AND NEW.processed)
            EXECUTE FUNCTION reject_conflicting_autopay_evidence();` : ''}
          `);
        }
        try {
          expect(await (await worker()).reconcileAttempt(attemptId)).toMatchObject({ status: 'unresolved' });
        } finally {
          if (!paginated) await db.raw('DROP FUNCTION reject_conflicting_autopay_evidence() CASCADE');
        }
        const recorded = await receipts();
        const retained = recorded.find((row) => failsAll || row.event_data.payment_intent_ids.length > 0);
        expect(recorded).toHaveLength(scenario === 'fallback receipt' ? 2 : 1);
        expect(retained).toMatchObject({
          processed: !failsAll,
          event_data: { payment_intent_ids: failsAll ? [] : paginated ? [first.id, second.id, third.id] : [first.id, second.id] },
        });
        featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
        vi.setSystemTime(new Date(Date.parse(reservation.reservedAt) + 73 * 3_600_000));
        for (let retry = 0; retry < 2; retry++) {
          const restarted = await worker();
          expect(await restarted.reconcileAttempt(attemptId, true)).toMatchObject({ status: 'unresolved' });
          await expect(restarted.createRetryAttempt(attemptId, new Date().toISOString())).rejects.toThrow(/unresolved/);
          expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
        }
        expect(await attempt()).toMatchObject({
          status: 'processing', payment_intent_id: null,
          ...(failsAll ? { failure_code: 'stripe_observation_unrecorded' } : {}),
        });
        for (const row of recorded) {
          expect(await receipts().where({ event_id: row.event_id }).first()).toEqual(row);
        }
        expect(list).toHaveBeenCalledTimes(paginated ? 4 : failsAll ? 1 : 3);
        expect(retrieve).not.toHaveBeenCalled();
        expect(directPayment.charge).toHaveBeenCalledExactlyOnceWith(request);
        expect(directPayment.reserveLink).not.toHaveBeenCalled();
        await expectCheckoutLedger(tenant, invoiceId, []);
      },
    );

    it.each(['missing intent ID', 'invalid continuation', 'malformed metadata', 'unattributed payment'] as const)(
      'T022 keeps collection held after Stripe history with %s',
      async (scenario) => {
        const { tenant, invoiceId, service, attemptId, attempt, request, reservation, list, retrieve, worker } =
          await interruptDirectAutopay();
        const intent = autopayIntentEvidence(tenant, request, 'pi_unresolved_history');
        if (scenario === 'missing intent ID') {
          list.mockResolvedValueOnce({ has_more: false, data: [{ ...intent, id: undefined }] });
        } else if (scenario === 'invalid continuation') {
          list.mockResolvedValueOnce({ has_more: true, data: [{ ...intent, metadata: { invoice_id: 'other-invoice' } }] })
            .mockResolvedValueOnce({ has_more: true, data: [] });
        } else if (scenario === 'malformed metadata') {
          list.mockResolvedValueOnce({ has_more: false, data: [{ ...intent, amount: 15_000, metadata: [] }] });
        } else {
          list.mockResolvedValueOnce({ has_more: false, data: [{ ...intent, metadata: { invoice_id: invoiceId } }] });
        }
        expect(await (await worker()).reconcileAttempt(attemptId)).toMatchObject({ status: 'unresolved' });
        const receipts = () => db('payment_webhook_events').where({
          tenant, invoice_id: invoiceId, event_type: 'psa.autopay.history_read',
        });
        const [retained] = await receipts();
        expect(retained).toMatchObject({ event_data: { payment_intent_ids: [] } });

        featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
        vi.setSystemTime(new Date(Date.parse(reservation.reservedAt) + 73 * 3_600_000));
        for (let retry = 0; retry < 2; retry++) {
          const restarted = await worker();
          expect(await restarted.reconcileAttempt(attemptId, true)).toMatchObject({ status: 'unresolved' });
          expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
          await expect(restarted.createRetryAttempt(attemptId, new Date().toISOString())).rejects.toThrow(/unresolved/);
        }
        expect(await receipts().where({ event_id: retained.event_id }).first()).toEqual(retained);
        expect(await attempt()).toMatchObject({ status: 'processing', payment_intent_id: null });
        expect(list).toHaveBeenCalledTimes(scenario === 'invalid continuation' ? 4 : 3);
        expect(retrieve).not.toHaveBeenCalled();
        expect(directPayment.charge).toHaveBeenCalledExactlyOnceWith(request);
        expect(directPayment.reserveLink).not.toHaveBeenCalled();
        await expectCheckoutLedger(tenant, invoiceId, []);
      },
    );

    it.each(
      (['reservation commit', 'start acknowledgement'] as const).flatMap((boundary) =>
        (['absent at hour 73', 'paid at hour 73', 'safe replay'] as const).map((outcome) => ({ boundary, outcome }))),
    )('T022 recovers an abandoned autopay history receipt after $boundary ($outcome)', async ({ boundary, outcome }) => {
      const { tenant, invoiceId, service, attemptId, attempt, request, reservation, list, retrieve, worker } =
        await interruptDirectAutopay();
      const interrupted = await worker();
      const { knex: receiptKnex } = interrupted as unknown as { knex: Knex };
      let interruptedAfterCommit = false;
      if (boundary === 'reservation commit') {
        const transactions = receiptKnex as {
          transaction(callback: (trx: Knex.Transaction) => Promise<unknown>): Promise<unknown>;
        };
        const transaction = transactions.transaction.bind(transactions);
        const cutAfterCommit = vi.spyOn(transactions, 'transaction').mockImplementationOnce(async (callback) => {
          await transaction(callback);
          interruptedAfterCommit = true;
          throw new Error('T022 interrupted immediately after history reservation commit');
        });
        try {
          expect(await interrupted.reconcileAttempt(attemptId)).toMatchObject({ status: 'unresolved' });
        } finally {
          cutAfterCommit.mockRestore();
        }
      } else {
        // Knex emits query-response after the autocommitted start update.
        // Drop its acknowledgement before the worker can call Stripe.
        const cut = (_result: unknown, query: { method: string; bindings?: unknown[] }) => {
          if (interruptedAfterCommit || query.method !== 'update' ||
              !query.bindings?.includes('psa.autopay.history_read') ||
              !query.bindings.includes('checkout_expiration_before_provider')) return;
          interruptedAfterCommit = true;
          throw new Error('T022 lost the durable observation start acknowledgement');
        };
        receiptKnex.client.on('query-response', cut);
        try {
          expect(await interrupted.reconcileAttempt(attemptId)).toMatchObject({ status: 'unresolved' });
        } finally {
          receiptKnex.client.removeListener('query-response', cut);
        }
      }
      expect(interruptedAfterCommit).toBe(true);
      expect(list).not.toHaveBeenCalled();
      expect(retrieve).not.toHaveBeenCalled();
      const [receipt] = await db('payment_webhook_events').where({
        tenant, invoice_id: invoiceId, event_type: 'psa.autopay.history_read',
      });
      expect(receipt).toMatchObject({ processed: false, event_data: { attempt_id: attemptId, reservation, payment_intent_ids: [] } });
      if (boundary === 'start acknowledgement') {
        expect(receipt.event_data).not.toHaveProperty('checkout_expiration_before_provider');
      }

      featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
      const replay = outcome === 'safe replay';
      const paid = outcome !== 'absent at hour 73';
      if (replay) {
        directPayment.charge.mockResolvedValueOnce({ status: 'succeeded', paymentIntentId: 'pi_replayed_after_abandoned_read' });
      } else {
        vi.setSystemTime(new Date(Date.parse(reservation.reservedAt) + 73 * 3_600_000));
      }
      const intent = autopayIntentEvidence(tenant, request, 'pi_after_abandoned_autopay_read');
      list.mockResolvedValueOnce({ has_more: true, data: [{ ...intent, id: 'pi_other_customer_invoice',
        metadata: { invoice_id: 'other-invoice' } }] })
        .mockResolvedValueOnce({ has_more: false, data: paid && !replay ? [intent] : [] });
      const expected = paid ? { status: 'succeeded' } : { status: 'cancelled', reason: 'no_intent_found' };
      expect(await (await worker()).reconcileAttempt(attemptId, true)).toEqual(expected);
      expect(await (await worker()).reconcileAttempt(attemptId, true)).toEqual(expected);
      expect(list.mock.calls.map(([query]) => query.starting_after)).toEqual([undefined, 'pi_other_customer_invoice']);
      expect(await attempt()).toMatchObject({ amount: 45_000 });
      await expectCheckoutLedger(tenant, invoiceId, paid ? [45_000] : []);
      expect(await db('transactions').where({ tenant, invoice_id: invoiceId, type: 'payment' }))
        .toHaveLength(paid ? 1 : 0);
      const sessionId = 'cs_after_abandoned_autopay_read';
      const url = 'https://checkout.stripe.com/after-abandoned-autopay-read';
      directPayment.reserveLink.mockResolvedValue({ id: sessionId, status: 'open', url });
      directPayment.linkStatus.mockResolvedValue(openCheckout(tenant, invoiceId, sessionId, 45_000, url));
      if (paid) {
        expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
        expect(directPayment.reserveLink).not.toHaveBeenCalled();
      } else {
        expect(await service.getOrCreatePaymentLink(invoiceId)).toMatchObject({ externalLinkId: sessionId });
        expect(await service.getOrCreatePaymentLink(invoiceId)).toMatchObject({ externalLinkId: sessionId });
        expect(directPayment.reserveLink).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            line_items: [expect.objectContaining({ price_data: expect.objectContaining({ unit_amount: 45_000 }) })],
          }),
          expect.any(String), false, expect.any(Function),
        );
      }
      expect(directPayment.charge.mock.calls.map(([submission]) => submission)).toEqual(
        replay ? [request, request] : [request],
      );
    });

    it.each(['first page', 'later page'] as const)(
      'T022 holds a competing cancellation while a live reader is waiting for the %s',
      async (page) => {
        const { tenant, invoiceId, service, attemptId, attempt, request, reservation, list, worker } =
          await interruptDirectAutopay();
        const first = { ...autopayIntentEvidence(tenant, request, 'pi_first'), status: 'processing', amount_received: 0 };
        const other = autopayIntentEvidence(tenant, request, 'pi_other');
        const canceled = { ...first, status: 'canceled' };
        const id = 'cs_competing_cancellation';
        const url = 'https://checkout.stripe.com/competing';
        directPayment.reserveLink.mockResolvedValue({ id, status: 'open', url });
        directPayment.linkStatus.mockResolvedValue(openCheckout(tenant, invoiceId, id, 45_000, url));
        let competingResult: unknown;
        let competingCheckout: unknown;
        let competingRetry: boolean | undefined;
        const compete = async () => {
          vi.setSystemTime(new Date(Date.parse(reservation.reservedAt) + 73 * 3_600_000));
          featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
          list.mockResolvedValueOnce({ has_more: false, data: [canceled] });
          const competing = await worker();
          competingResult = await competing.reconcileAttempt(attemptId, true);
          competingCheckout = await service.getOrCreatePaymentLink(invoiceId);
          competingRetry = await competing.createRetryAttempt(attemptId, new Date().toISOString())
            .then(() => true, () => false);
        };
        list.mockImplementationOnce(async () => {
          if (page === 'first page') {
            await compete();
            // The competing read consumed its page. Queue the live reader's continuation.
            list.mockResolvedValueOnce({ has_more: false, data: [other] });
          }
          return { has_more: true, data: [first] };
        });
        if (page === 'later page') {
          list.mockImplementationOnce(async ({ starting_after }) => {
            expect(starting_after).toBe(first.id);
            await compete();
            return { has_more: false, data: [other] };
          });
        }

        expect(await (await worker()).reconcileAttempt(attemptId)).toMatchObject({ status: 'unresolved' });
        expect(competingResult).toMatchObject({ status: 'unresolved', recoveryPending: true });
        expect(competingCheckout).toBeNull();
        expect(competingRetry).toBe(false);
        const evidence = await db('payment_webhook_events').where({
          tenant, invoice_id: invoiceId, event_type: 'psa.autopay.history_read',
        }).pluck('event_data');
        expect(new Set(evidence.flatMap((row) => row.payment_intent_ids))).toEqual(new Set([first.id, other.id]));
        const restarted = await worker();
        list.mockResolvedValueOnce({ has_more: false, data: [canceled] });
        expect(await restarted.reconcileAttempt(attemptId, true)).toMatchObject({ status: 'unresolved' });
        await expect(restarted.createRetryAttempt(attemptId, new Date().toISOString())).rejects.toThrow(/unresolved/);
        expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
        expect(await attempt()).toMatchObject({ status: 'processing', payment_intent_id: null });
        expect(await db('invoice_autopay_attempts').where({ tenant, invoice_id: invoiceId })).toHaveLength(1);
        expect(directPayment.reserveLink).not.toHaveBeenCalled();
        expect(directPayment.charge).toHaveBeenCalledTimes(1);
        await expectCheckoutLedger(tenant, invoiceId, []);
      },
    );

    it.each(['processing', 'succeeded'] as const)(
      'T022 durably observes a %s autopay on the first page before Stripe continuation fails',
      async (status) => {
        const { tenant, invoiceId, service, attemptId, attempt, request, reservation, list, retrieve, worker } =
          await interruptDirectAutopay();
        const succeeded = autopayIntentEvidence(tenant, request, 'pi_first_page_autopay');
        const observed = { ...succeeded, status, amount_received: status === 'succeeded' ? request.amount : 0 };
        const receipts = () => db('payment_webhook_events').where({
          tenant, invoice_id: invoiceId, provider_type: 'stripe', event_type: 'psa.autopay.history_read',
        });
        let continuationEvidence: unknown;
        let concurrentResult: unknown;
        list.mockResolvedValueOnce({ has_more: true, data: [observed] })
          .mockImplementationOnce(async ({ starting_after }) => {
            expect(starting_after).toBe(observed.id);
            continuationEvidence = (await receipts().first())?.event_data;
            vi.setSystemTime(new Date(Date.parse(reservation.reservedAt) + 73 * 3_600_000));
            retrieve.mockResolvedValue(succeeded);
            concurrentResult = await (await worker()).reconcileAttempt(attemptId, true);
            throw new Error('Stripe continuation unavailable');
          });

        expect(await (await worker()).reconcileAttempt(attemptId)).toMatchObject({ status: 'unresolved' });
        expect(continuationEvidence).toMatchObject({
          attempt_id: attemptId, reservation, payment_intent_ids: [observed.id],
        });
        expect(concurrentResult).toMatchObject({ status: 'unresolved' });
        expect(retrieve).not.toHaveBeenCalled();
        expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();

        featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
        // A complete empty list and failed exact read cannot override the receipt.
        retrieve.mockRejectedValueOnce(new Error('Stripe exact read unavailable'));
        expect(await (await worker()).reconcileAttempt(attemptId, true)).toMatchObject({ status: 'unresolved' });
        expect(await attempt()).toMatchObject({ status: 'processing' });
        expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
        expect(directPayment.reserveLink).not.toHaveBeenCalled();
        await expectCheckoutLedger(tenant, invoiceId, []);

        // Losing the worker after the page commit releases its ownership
        // lock without acknowledging the receipt.
        await receipts().update({ processed: false, processing_status: 'processing', processed_at: null });
        retrieve.mockResolvedValue(succeeded);
        expect(await (await worker()).reconcileAttempt(attemptId, true)).toEqual({ status: 'succeeded' });
        expect(retrieve).toHaveBeenLastCalledWith(observed.id);
        expect(await (await worker()).reconcileAttempt(attemptId, true)).toEqual({ status: 'succeeded' });
        await expectCheckoutLedger(tenant, invoiceId, [45_000]);
        expect(await db('transactions').where({ tenant, invoice_id: invoiceId, type: 'payment' })).toHaveLength(1);
        expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
        expect(directPayment.charge).toHaveBeenCalledTimes(1);
      },
    );

    it('T022 keeps an abandoned history read held after losing the evidence fence acknowledgement', async () => {
      const { tenant, invoiceId, service, attemptId, attempt, request, reservation, list, worker } =
        await interruptDirectAutopay();
      const interrupted = await worker();
      const { knex: receiptKnex } = interrupted as unknown as { knex: Knex };
      const intent = autopayIntentEvidence(tenant, request, 'pi_after_evidence_fence');
      list.mockResolvedValueOnce({ has_more: false, data: [intent] });
      let lostAcknowledgement = false;
      const cut = (_result: unknown, query: { method: string; bindings?: unknown[] }) => {
        if (query.method !== 'update' || !query.bindings?.includes('stripe_observation_repeatable_read') ||
            query.bindings.includes('checkout_expiration_before_provider')) return;
        lostAcknowledgement = true;
        throw new Error('T022 lost the durable evidence fence acknowledgement');
      };
      receiptKnex.client.on('query-response', cut);
      try {
        expect(await interrupted.reconcileAttempt(attemptId)).toMatchObject({ status: 'unresolved' });
      } finally {
        receiptKnex.client.removeListener('query-response', cut);
      }
      expect(lostAcknowledgement).toBe(true);
      expect(list).toHaveBeenCalledTimes(1);
      const receipt = await db('payment_webhook_events').where({
        tenant, invoice_id: invoiceId, event_type: 'psa.autopay.history_read',
      }).whereRaw("event_data->'payment_intent_ids' <> '[]'::jsonb").first();
      expect(receipt).toMatchObject({
        processed: true, processing_status: 'completed',
        event_data: { payment_intent_ids: [intent.id], succeeded_intent_id: intent.id },
      });
      expect(receipt.event_data).not.toHaveProperty('stripe_observation_repeatable_read');

      featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
      vi.setSystemTime(new Date(Date.parse(reservation.reservedAt) + 73 * 3_600_000));
      expect(await (await worker()).reconcileAttempt(attemptId, true)).toMatchObject({ status: 'unresolved' });
      expect(await attempt()).toMatchObject({ status: 'processing', payment_intent_id: null });
      expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
      expect(directPayment.charge).toHaveBeenCalledTimes(1);
      expect(directPayment.reserveLink).not.toHaveBeenCalled();
      await expectCheckoutLedger(tenant, invoiceId, []);
    });

    it.each([
      { status: 'processing', fault: 'update only' },
      { status: 'succeeded', fault: 'update only' },
      { status: 'processing', fault: 'fallback insert' },
      { status: 'processing', fault: 'all receipt writes' },
      { status: 'succeeded', fault: 'all receipt writes' },
      { status: 'processing', fault: 'update with competing success' },
    ] as const)('T022 holds $status autopay after a rejected evidence fence update ($fault)', async ({
      status, fault,
    }) => {
      const rejectAll = fault === 'all receipt writes';
      const rejectInsert = rejectAll || fault === 'fallback insert';
      const conflict = fault === 'update with competing success';
      const { tenant, invoiceId, service, attemptId, attempt, request, reservation, list, retrieve, worker } =
        await interruptDirectAutopay();
      const succeeded = autopayIntentEvidence(tenant, request, 'pi_rejected_evidence_fence');
      const intent = { ...succeeded, status, amount_received: status === 'succeeded' ? request.amount : 0 };
      const competing = { ...succeeded, id: 'pi_competing_success' };
      list.mockResolvedValueOnce({ has_more: false, data: conflict ? [intent, competing] : [intent] });
      await db.raw(`
        CREATE FUNCTION reject_autopay_fence() RETURNS trigger LANGUAGE plpgsql AS $func$
        BEGIN RAISE EXCEPTION 'T022 rejected autopay fence write'; END; $func$;
        CREATE TRIGGER reject_autopay_fence BEFORE UPDATE ON payment_webhook_events
        FOR EACH ROW WHEN (NEW.event_type = 'psa.autopay.history_read'
          AND OLD.event_data->>'stripe_observation_repeatable_read' = 'true'
          AND NEW.event_data->>'stripe_observation_repeatable_read' IS NULL)
        EXECUTE FUNCTION reject_autopay_fence();
      `);
      try {
        if (rejectAll) {
          await db.raw(`
            CREATE TRIGGER reject_autopay_hold BEFORE UPDATE ON payment_webhook_events
            FOR EACH ROW WHEN (NEW.event_type = 'psa.autopay.history_read' AND NEW.processing_status = 'failed')
            EXECUTE FUNCTION reject_autopay_fence();
          `);
        }
        if (rejectInsert) {
          await db.raw(`
            CREATE TRIGGER reject_autopay_fallback BEFORE INSERT ON payment_webhook_events
            FOR EACH ROW WHEN (NEW.event_type = 'psa.autopay.history_read' AND NEW.processed)
            EXECUTE FUNCTION reject_autopay_fence();
          `);
        }
        expect(await (await worker()).reconcileAttempt(attemptId)).toMatchObject({ status: 'unresolved' });
      } finally {
        await db.raw('DROP FUNCTION reject_autopay_fence() CASCADE');
      }
      expect(list).toHaveBeenCalledTimes(1);
      const receipts = () => db('payment_webhook_events').where({
        tenant, invoice_id: invoiceId, event_type: 'psa.autopay.history_read',
      });
      const recorded = await receipts();
      const retained = recorded.find((row) => rejectInsert || row.event_data.payment_intent_ids.length > 0);
      expect(recorded).toHaveLength(rejectInsert ? 1 : 2);
      expect(retained).toMatchObject(rejectInsert ? {
        processed: false, processing_status: rejectAll ? 'processing' : 'failed',
        event_data: { payment_intent_ids: [], stripe_observation_repeatable_read: true },
      } : {
        processed: true, processing_status: 'completed',
        event_data: { payment_intent_ids: conflict ? [intent.id, competing.id] : [intent.id] },
      });
      if (rejectAll) expect(await attempt()).toMatchObject({ failure_code: 'stripe_observation_unrecorded' });
      if (conflict) expect(retained.event_data.succeeded_intent_id).toBe(competing.id);
      if (status === 'succeeded' && !rejectInsert) expect(retained.event_data.succeeded_intent_id).toBe(intent.id);

      featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
      vi.setSystemTime(new Date(Date.parse(reservation.reservedAt) + 73 * 3_600_000));
      list.mockResolvedValueOnce({ has_more: false, data: [] });
      const sessionId = 'cs_after_rejected_evidence_fence';
      const url = 'https://checkout.stripe.com/after-rejected-evidence-fence';
      directPayment.reserveLink.mockResolvedValue({ id: sessionId, status: 'open', url });
      directPayment.linkStatus.mockResolvedValue(openCheckout(tenant, invoiceId, sessionId, 45_000, url));

      expect(await (await worker()).reconcileAttempt(attemptId, true)).toMatchObject({ status: 'unresolved' });
      expect(await receipts().where({ event_id: retained.event_id }).first()).toEqual(retained);
      expect(await attempt()).toMatchObject({ status: 'processing', payment_intent_id: null });
      expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
      expect(directPayment.reserveLink).not.toHaveBeenCalled();
      await expectCheckoutLedger(tenant, invoiceId, []);

      if (rejectInsert || conflict) {
        list.mockResolvedValueOnce({ has_more: false, data: [{ ...intent, status: 'canceled', amount_received: 0 }] });
        const restarted = await worker();
        expect(await restarted.reconcileAttempt(attemptId, true)).toMatchObject({ status: 'unresolved' });
        await expect(restarted.createRetryAttempt(attemptId, new Date().toISOString())).rejects.toThrow(/unresolved/);
        expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
        expect(await attempt()).toMatchObject({ status: 'processing', payment_intent_id: null });
        await expectCheckoutLedger(tenant, invoiceId, []);
      } else {
        retrieve.mockResolvedValue(succeeded);
        expect(await (await worker()).reconcileAttempt(attemptId, true)).toEqual({ status: 'succeeded' });
        expect(await (await worker()).reconcileAttempt(attemptId, true)).toEqual({ status: 'succeeded' });
        await expectCheckoutLedger(tenant, invoiceId, [45_000]);
      }
      expect(directPayment.charge).toHaveBeenCalledTimes(1);
    });

    it.each(['failed write', 'all writes failed', 'later-page writes failed', 'same-page conflict', 'later-page conflict'] as const)(
      'T022 protects an observed autopay across an empty retry after %s',
      async (problem) => {
        const { tenant, invoiceId, service, attemptId, attempt, request, reservation, list, retrieve, worker } =
          await interruptDirectAutopay();
        const intent = { ...autopayIntentEvidence(tenant, request, 'pi_autopay_uncertain'),
          status: 'processing', amount_received: 0 };
        const failOnLaterPage = problem === 'later-page writes failed';
        const failAllWrites = problem === 'all writes failed' || failOnLaterPage;
        const failWrite = failAllWrites || problem === 'failed write';
        const samePage = problem === 'same-page conflict';
        const conflict = { ...intent, id: 'pi_autopay_conflict' };
        if (failWrite) {
          await db.raw(`
            CREATE FUNCTION reject_autopay_page_evidence() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN RAISE EXCEPTION 'T022 observation write failed'; END; $$;
            CREATE TRIGGER reject_autopay_page_evidence BEFORE ${failAllWrites ? 'INSERT OR UPDATE' : 'UPDATE'} ON payment_webhook_events
            FOR EACH ROW WHEN (NEW.event_type = 'psa.autopay.history_read' AND
              jsonb_exists(NEW.event_data->'payment_intent_ids', '${failOnLaterPage ? conflict.id : intent.id}'))
            EXECUTE FUNCTION reject_autopay_page_evidence();
          `);
        }
        list.mockResolvedValueOnce({ has_more: !samePage, data: samePage ? [intent, conflict] : [intent] });
        if ((!failWrite || failOnLaterPage) && !samePage) {
          list.mockResolvedValueOnce({ has_more: false, data: [conflict] });
        }
        try {
          expect(await (await worker()).reconcileAttempt(attemptId)).toMatchObject({ status: 'unresolved' });
          expect(list).toHaveBeenCalledTimes((failWrite && !failOnLaterPage) || samePage ? 1 : 2);
        } finally {
          if (failWrite) {
            await db.raw('DROP TRIGGER reject_autopay_page_evidence ON payment_webhook_events; DROP FUNCTION reject_autopay_page_evidence()');
          }
        }

        const receipt = await db('payment_webhook_events').where({
          tenant, invoice_id: invoiceId, event_type: 'psa.autopay.history_read',
        }).first();
        expect(receipt).toMatchObject({
          processed: !failAllWrites,
          processing_status: failAllWrites ? 'failed' : 'completed',
          event_data: {
            payment_intent_ids: problem === 'all writes failed' ? [] : failWrite ? [intent.id] : [intent.id, conflict.id],
          },
        });
        expect(receipt.event_data).not.toHaveProperty('checkout_expiration_before_provider');
        featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
        vi.setSystemTime(new Date(Date.parse(reservation.reservedAt) + 73 * 3_600_000));
        expect(await (await worker()).reconcileAttempt(attemptId, true)).toMatchObject({ status: 'unresolved' });
        if (problem === 'failed write') {
          expect(retrieve).toHaveBeenCalledExactlyOnceWith(intent.id);
        } else {
          expect(retrieve).not.toHaveBeenCalled();
        }
        expect(await attempt()).toMatchObject({ status: 'processing', payment_intent_id: null });
        expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
        if (failWrite) {
          // A later exact result for the first candidate still cannot rule
          // out an observation that failed to persist on a subsequent page.
          const laterIntent = failOnLaterPage ? intent.id : 'pi_autopay_other';
          list.mockResolvedValueOnce({ has_more: false, data: [{ ...intent, id: laterIntent, status: 'canceled' }] });
          expect(await (await worker()).reconcileAttempt(attemptId, true)).toMatchObject({ status: 'unresolved' });
          expect(await attempt()).toMatchObject({ status: 'processing', payment_intent_id: null });
          expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
          await expectCheckoutLedger(tenant, invoiceId, []);
          await expect((await worker()).createRetryAttempt(attemptId, new Date().toISOString())).rejects.toThrow(/unresolved/);
        }
        expect(directPayment.charge).toHaveBeenCalledTimes(1);
        expect(directPayment.reserveLink).not.toHaveBeenCalled();
        await expectCheckoutLedger(tenant, invoiceId, []);
      },
    );

    it.each(['bank', 'unconfirmed', 'unexplained'] as const)(
      'T022 reconciles definitive Stripe absence against a 100-dollar %s balance reduction',
      async (source) => {
        const { tenant, invoiceId, service, attemptId, attempt, request, reservation, list, worker } =
          await interruptDirectAutopay();
        if (source === 'unexplained') {
          await db('invoices').where({ tenant, invoice_id: invoiceId }).update({ total_amount: 40_000 });
        } else {
          const { recordExternalPayment } = await import('@alga-psa/billing/services/accountingSync/recordExternalPayment');
          expect(await recordExternalPayment(db, tenant, {
            invoiceId, amount: 10_000, provider: 'bank_transfer', referenceNumber: 'bank-confirmed',
            currency: request.currency, paymentDate: new Date(Date.parse(reservation.reservedAt) - 86_400_000),
          })).toMatchObject({ success: true, paymentRecorded: true });
          if (source === 'unconfirmed') {
            await db('invoice_payments').where({ tenant, invoice_id: invoiceId }).update({ status: 'pending' });
          }
        }

        featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
        vi.setSystemTime(new Date(Date.parse(reservation.reservedAt) + 73 * 3_600_000));
        const firstPage = { has_more: true, data: [{
          ...autopayIntentEvidence(tenant, request, 'pi_other_history_payment'), metadata: { invoice_id: 'other-invoice' },
        }] };
        list.mockResolvedValueOnce(firstPage).mockRejectedValueOnce(new Error('Stripe history unavailable'));
        expect(await (await worker()).reconcileAttempt(attemptId, true)).toMatchObject({ status: 'unresolved' });
        expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
        expect(await attempt()).toMatchObject({ status: 'processing', payment_intent_id: null });

        if (source === 'bank') {
          const receipts = () => db('payment_webhook_events').where({
            tenant, invoice_id: invoiceId, event_type: 'psa.autopay.history_read',
          });
          const original = await receipts().first();
          expect(original).toMatchObject({ processed: false, event_data: { payment_intent_ids: [] } });
          list.mockResolvedValueOnce(firstPage).mockRejectedValueOnce(new Error('Replacement history interrupted'));
          expect(await (await worker()).reconcileAttempt(attemptId, true)).toMatchObject({ status: 'unresolved' });
          expect(await receipts().where({ event_id: original.event_id }).first()).toEqual(original);
          expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
          const cancelled = { status: 'cancelled', reason: 'no_intent_found' };
          expect(await (await worker()).reconcileAttempt(attemptId, true)).toEqual(cancelled);
          expect(await receipts()).toEqual([]);
          expect(await (await worker()).reconcileAttempt(attemptId, true)).toEqual(cancelled);
          const id = 'cs_after_bank_payment';
          const url = 'https://checkout.stripe.com/after-bank-payment';
          directPayment.reserveLink.mockResolvedValue({ id, status: 'open', url });
          directPayment.linkStatus.mockResolvedValue(openCheckout(tenant, invoiceId, id, 35_000, url));
          expect(await service.getOrCreatePaymentLink(invoiceId)).toMatchObject({ externalLinkId: id });
          expect(directPayment.reserveLink).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
              line_items: [expect.objectContaining({ price_data: expect.objectContaining({ unit_amount: 35_000 }) })],
            }),
            expect.any(String), false, expect.any(Function),
          );
        } else {
          expect(await (await worker()).reconcileAttempt(attemptId, true)).toMatchObject({ status: 'unresolved' });
          expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
          expect(directPayment.reserveLink).not.toHaveBeenCalled();
        }
        expect(directPayment.charge).toHaveBeenCalledTimes(1);
        expect(await db('invoice_payments').where({ tenant, invoice_id: invoiceId, payment_method: 'stripe' })).toEqual([]);
      },
    );

    it.each([0, 73])('T022 recovers when a worker disappears at the submission boundary (%s hours)', async (hours) => {
      const { tenant, invoiceId, autopay, service, attemptId, remoteConnectionId } = await recoveredCheckoutFixture();
      const attempt = () => db('invoice_autopay_attempts').where({ tenant, attempt_id: attemptId });
      const original = await attempt().first();
      // Suspend the submit closure before any request reaches the provider. The
      // original execution never returns, throws, or runs cleanup.
      let atBoundary!: () => void;
      const boundary = new Promise<void>((resolve) => { atBoundary = resolve; });
      const accepted = new Map<string, SavedPaymentMethodChargeResult>();
      let replayArrived!: () => void;
      const overlappingReplay = new Promise<void>((resolve) => { replayArrived = resolve; });
      const providerCharge = vi.fn(async (request: ChargeSavedPaymentMethodRequest) => {
        let result = accepted.get(request.idempotencyKey);
        if (result) {
          replayArrived();
          return result;
        }
        result = { status: 'succeeded', paymentIntentId: 'pi_t022_resumed' };
        accepted.set(request.idempotencyKey, result);
        await overlappingReplay;
        return result;
      });
      directPayment.charge.mockImplementationOnce(() => {
        atBoundary();
        return new Promise(() => {});
      }).mockImplementation(providerCharge);
      void autopay.executeAttempt(attemptId);
      await boundary;

      expect(providerCharge).not.toHaveBeenCalled();
      const reserved = await attempt().first();
      expect(reserved).toMatchObject({
        status: 'processing', amount: 45_000, payment_intent_id: null, idempotency_key: original.idempotency_key,
        submission_reservation: { request: directPayment.charge.mock.calls[0][0] },
      });
      expect(reserved.submission_reservation.request).toMatchObject({
        amount: 45_000, attemptId, idempotencyKey: original.idempotency_key,
      });
      expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
      featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
      const { AutopayService } = await import('../../../../ee/server/src/lib/payments/AutopayService');
      const restarted = await AutopayService.create(tenant);
      expect(await restarted.prepareInvoiceAutopay(invoiceId)).toMatchObject({ attemptId });
      directPayment.retrieveIntent.mockResolvedValue(null);
      if (hours) {
        vi.setSystemTime(new Date(Date.parse(reserved.submission_reservation.reservedAt) + hours * 3_600_000));
        expect(await restarted.reconcileAttempt(attemptId)).toMatchObject({ status: 'unresolved' });
        expect(await restarted.reconcileAttempt(attemptId, true)).toMatchObject({
          status: 'cancelled', reason: 'no_intent_found',
        });
        expect(await restarted.prepareInvoiceAutopay(invoiceId, true)).toMatchObject({
          status: 'skip', reason: 'protected_attempt_closed',
        });
        expect(providerCharge).not.toHaveBeenCalled();
        expect(await attempt().first()).toMatchObject({ status: 'cancelled', amount: 45_000 });
        await expectCheckoutLedger(tenant, invoiceId, []);
        directPayment.reserveLink.mockResolvedValue({
          id: 'cs_t022_after_absence', status: 'open', url: 'https://checkout.stripe.com/after-absence',
        });
        directPayment.linkStatus.mockResolvedValue(openCheckout(
          tenant, invoiceId, 'cs_t022_after_absence', 45_000, 'https://checkout.stripe.com/after-absence',
        ));
        expect(await service.getOrCreatePaymentLink(invoiceId)).toMatchObject({ externalLinkId: 'cs_t022_after_absence' });
        expect(directPayment.reserveLink).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ line_items: [expect.objectContaining({ price_data: expect.objectContaining({ unit_amount: 45_000 }) })] }),
          expect.any(String), false, expect.any(Function),
        );
      } else {
        const overlappingWorker = await AutopayService.create(tenant);
        expect(await Promise.all([
          restarted.reconcileAttempt(attemptId), overlappingWorker.executeAttempt(attemptId),
        ])).toEqual([{ status: 'succeeded' }, { status: 'succeeded' }]);
        expect(providerCharge.mock.calls).toEqual([
          [reserved.submission_reservation.request], [reserved.submission_reservation.request],
        ]);
        expect(accepted.size).toBe(1);
        expect(directPayment.reserveLink).not.toHaveBeenCalled();
        await expectCheckoutLedger(tenant, invoiceId, [45_000]);
      }
      const postings = await db('transactions').where({ tenant, invoice_id: invoiceId, type: 'payment' });
      expect(postings.map(({ amount }) => Number(amount))).toEqual(hours ? [] : [45_000]);
      expect(await attempt().first()).toMatchObject({ idempotency_key: original.idempotency_key });
      expect(await db('invoice_autopay_attempts').where({ tenant, invoice_id: invoiceId })).toHaveLength(1);
      expect(await readRequests(remoteConnectionId)).toHaveLength(0);
    });

    it.each(['lost response', 'worker disappears'])('T022 reconciles an accepted charge after %s and protects inconclusive lookups', async (interruption) => {
      const { tenant, invoiceId, autopay, service, attemptId, remoteConnectionId } = await recoveredCheckoutFixture();
      const attempt = () => db('invoice_autopay_attempts').where({ tenant, attempt_id: attemptId });
      const accepted = new Map<string, ReturnType<typeof autopayIntentEvidence>>();
      let acceptedByStripe!: () => void;
      const acceptedSignal = new Promise<void>((resolve) => { acceptedByStripe = resolve; });
      directPayment.charge.mockImplementationOnce((request) => {
        accepted.set(request.attemptId, autopayIntentEvidence(tenant, request, 'pi_t022_accepted_without_response'));
        acceptedByStripe();
        if (interruption === 'lost response') return Promise.reject(new Error('Stripe response lost'));
        return new Promise(() => {});
      });
      const execution = autopay.executeAttempt(attemptId);
      await acceptedSignal;
      if (interruption === 'lost response') expect(await execution).toMatchObject({ status: 'processing' });
      const reserved = await attempt().first();
      expect(reserved).toMatchObject({
        payment_intent_id: null, submission_reservation: { request: directPayment.charge.mock.calls[0][0] },
      });
      vi.setSystemTime(new Date(Date.parse(reserved.submission_reservation.reservedAt) + 73 * 3_600_000));
      featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
      const { AutopayService } = await import('../../../../ee/server/src/lib/payments/AutopayService');
      const worker = await AutopayService.create(tenant);
      directPayment.retrieveIntent.mockRejectedValueOnce(new Error('Stripe unavailable'));
      expect(await worker.reconcileAttempt(attemptId, true)).toMatchObject({ status: 'unresolved', recoveryPending: true });
      directPayment.retrieveIntent.mockResolvedValueOnce(undefined);
      expect(await worker.reconcileAttempt(attemptId, true)).toMatchObject({ status: 'unresolved', recoveryPending: true });
      directPayment.retrieveIntent.mockResolvedValueOnce({ ...accepted.get(attemptId), amount: 50_000 });
      expect(await worker.reconcileAttempt(attemptId, true)).toMatchObject({ status: 'unresolved', recoveryPending: true });
      expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
      await worker.finishAutopayWithFallback(invoiceId, attemptId, 'payment_failed');
      await expect(worker.createRetryAttempt(attemptId, new Date().toISOString())).rejects.toThrow(/unresolved/);
      expect(await attempt().first()).toMatchObject({ status: 'processing', idempotency_key: reserved.idempotency_key });
      expect(directPayment.reserveLink).not.toHaveBeenCalled();
      await expectCheckoutLedger(tenant, invoiceId, []);

      let observing!: () => void;
      const observed = new Promise<void>((resolve) => { observing = resolve; });
      let reportAbsence!: (result: null) => void;
      directPayment.observeReservedIntent.mockImplementation(async (_reservation, intentId, _isResolvedCheckout, capturePage) => {
        const intent = await directPayment.retrieveIntent(attemptId);
        if (intent && !intentId && !await capturePage([intent])) return undefined;
        return intent;
      });
      directPayment.retrieveIntent.mockImplementationOnce(() => {
        observing();
        return new Promise<null>((resolve) => { reportAbsence = resolve; });
      }).mockImplementation(async (id) => accepted.get(id));
      const staleWorker = await AutopayService.create(tenant);
      const staleReconciliation = staleWorker.reconcileAttempt(attemptId, true);
      await observed;
      directPayment.retrieveIntent.mockResolvedValueOnce({
        ...accepted.get(attemptId), status: 'processing', amount_received: 0,
      });
      expect(await worker.reconcileAttempt(attemptId, true)).toMatchObject({ status: 'unresolved', recoveryPending: true });
      expect(await attempt().first()).toMatchObject({ status: 'processing', payment_intent_id: null });
      directPayment.retrieveIntent.mockResolvedValueOnce({
        ...accepted.get(attemptId), status: 'processing', amount_received: 0,
      });
      reportAbsence(null);
      expect(await staleReconciliation).toMatchObject({ status: 'unresolved' });
      expect(await attempt().first()).toMatchObject({
        status: 'processing', payment_intent_id: 'pi_t022_accepted_without_response',
      });
      expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
      const otherWorker = await AutopayService.create(tenant);
      expect(await Promise.all([
        worker.reconcileAttempt(attemptId, true), otherWorker.reconcileAttempt(attemptId, true),
      ])).toEqual([{ status: 'succeeded' }, { status: 'succeeded' }]);
      expect(await worker.executeAttempt(attemptId)).toEqual({ status: 'succeeded' });
      expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
      expect(await readRequests(remoteConnectionId)).toHaveLength(0);
      expect(directPayment.charge).toHaveBeenCalledTimes(1);
      expect(accepted.size).toBe(1);
      expect(await attempt().first()).toMatchObject({
        status: 'succeeded', payment_intent_id: 'pi_t022_accepted_without_response', amount: 45_000,
      });
      await expectCheckoutLedger(tenant, invoiceId, [45_000]);
      const postings = await db('transactions').where({ tenant, invoice_id: invoiceId, type: 'payment' });
      expect(postings).toHaveLength(1);
      expect(Number(postings[0].amount)).toBe(45_000);
      expect(postings[0].metadata).toMatchObject({ stripe_payment_intent_id: 'pi_t022_accepted_without_response' });
    });

    it.each(['creating', 'checkout_creating'])('T022 honors an uncertain %s claim from either version', async (status) => {
      const { tenant, invoiceId, autopay, service, attemptId } = await recoveredCheckoutFixture();
      const claim = await seedCheckout(tenant, invoiceId, status);
      featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
      expect(await service.getInvoicePaymentStatus(invoiceId)).toBeNull();
      expect(directPayment.linkStatus).not.toHaveBeenCalled();
      expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
      await expect(autopay.executeAttempt(attemptId)).rejects.toThrow(/Checkout/);
      expect(directPayment.reserveLink).not.toHaveBeenCalled();
      expect(directPayment.charge).not.toHaveBeenCalled();
      expect(await claim.link()).toMatchObject({ status });
      await expectCheckoutLedger(tenant, invoiceId, []);
    });

    it.each(['expired', 'posted'])('T022 releases only the exact mixed-version Checkout claim when %s', async (outcome) => {
      const { tenant, invoiceId, service } = await recoveredCheckoutFixture();
      const oldClaim = randomUUID();
      const newerClaim = randomUUID();
      const links = () => db('invoice_payment_links').where({ tenant, invoice_id: invoiceId });
      await links().insert([
        { tenant, invoice_id: invoiceId, link_id: oldClaim, external_link_id: `creating:${oldClaim}`,
          provider_type: 'stripe', url: '', amount: 15_000, currency: 'USD', status: 'checkout_creating' },
        { tenant, invoice_id: invoiceId, link_id: newerClaim, external_link_id: newerClaim,
          provider_type: 'stripe', url: '', amount: 30_000, currency: 'USD', status: 'creating' },
      ]);
      featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
      const externalLinkId = 'cs_t022_lost_create_response';
      const paid = outcome === 'posted';
      const event = {
        eventId: 'evt_t022_reserved_s12', provider: 'stripe' as const, invoiceId, externalLinkId,
        eventType: paid ? 'checkout.session.completed' : 'checkout.session.expired',
        status: paid ? 'succeeded' as const : 'cancelled' as const,
        amount: 15_000, currency: 'USD', paymentIntentId: paid ? 'pi_t022_reserved_s12' : undefined,
        payload: { data: { object: {
          id: externalLinkId, status: paid ? 'complete' : 'expired', payment_status: paid ? 'paid' : 'unpaid',
          amount_total: 15_000, currency: 'usd',
          metadata: { tenant_id: tenant, invoice_id: invoiceId, payment_link_id: oldClaim },
        } } },
      };
      expect(await service.processWebhookEvent(event)).toMatchObject({ success: true, paymentRecorded: paid });
      expect(await service.processWebhookEvent(event)).toMatchObject({ success: true, paymentRecorded: false });
      expect(await links().where({ link_id: oldClaim }).first()).toMatchObject({
        status: paid ? 'completed' : 'expired', external_link_id: externalLinkId,
      });
      expect(await links().where({ link_id: newerClaim }).first()).toMatchObject({ status: 'creating' });
      expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
      expect(directPayment.reserveLink).not.toHaveBeenCalled();
      await expectCheckoutLedger(tenant, invoiceId, paid ? [15_000] : []);
    });

    it.each([
      { scenario: 'no credit', status: 'checkout_creating', collectible: 50_000 },
      { scenario: 'auto-apply disabled', status: 'creating', collectible: 50_000 },
      { scenario: 'auto-apply disabled after rollback', status: 'expire_pending', collectible: 50_000 },
      { scenario: 'zero balance', status: 'expire_pending', collectible: 0 },
      { scenario: 'withdrawn delegation', status: 'completed', collectible: 0 },
      { scenario: 'no credit with an active session', status: 'active', collectible: 50_000 },
      { scenario: 'auto-apply disabled with an active session after rollback', status: 'active', collectible: 50_000 },
      { scenario: 'zero balance with an active session', status: 'active', collectible: 0 },
      { scenario: 'withdrawn delegation with an active session', status: 'active', collectible: 0 },
    ])('T022 retains the scheduled Checkout hold with $scenario', async ({ scenario, status, collectible }) => {
      const { PaymentService } = await import('../../../../ee/server/src/lib/payments/PaymentService');
      const tenant = await createTenant(db, `T022 ${scenario}`);
      authContext.tenant = tenant;
      const { connectionId, remoteConnectionId } = await connectTenant(tenant, {
        enabledCapabilities: { card: true, autopay: true },
      });
      const credit = scenario.startsWith('no credit') ? 0 : 5_000;
      const { invoiceId, clientId, profileId, creditId } = await seedCreditInvoice(tenant, { profile: true, credit });
      await seedAutopayAuthorization(tenant, connectionId, clientId, profileId!);
      await db.transaction((trx) => finalizeInvoiceWithKnex(invoiceId, trx, tenant, null));

      const withdrawn = scenario.startsWith('withdrawn delegation');
      // With policy off, withdrawal can reach its release path without a drawdown.
      if (scenario.startsWith('auto-apply disabled') || withdrawn) {
        await db('default_billing_settings').insert({ tenant, credit_auto_apply_enabled: false });
      }
      if (withdrawn) {
        authContext.userId = await createUser(db, tenant);
        await expect(withdrawAlgaPayInvoiceDelegationAction({ invoiceId, reason: 'Stop online collection' }))
          .resolves.toMatchObject({ summary: { state: 'withdrawn' } });
      }
      const command = () => db('algapay_command_outbox').where({
        tenant, operation: ALGAPAY_OPERATION_PAYMENT_REQUEST_PUBLISH,
      }).first();
      const delegation = () => db('algapay_invoice_delegations').where({ tenant, invoice_id: invoiceId }).first();
      const allocations = () => db('credit_allocations').where({ tenant, invoice_id: invoiceId });
      const payments = () => db('invoice_payments').where({ tenant, invoice_id: invoiceId });
      const links = () => db('invoice_payment_links').where({ tenant, invoice_id: invoiceId });
      const intentId = 'pi_t022_held_checkout';
      const { externalLinkId, link } = await seedCheckout(tenant, invoiceId, status);
      const { link_id: linkId, url } = await link();
      const creating = status === 'creating' || status === 'checkout_creating';
      const active = status === 'active';
      await links().update({
        amount: 50_000,
        ...(creating ? {
          external_link_id: `creating:${linkId}`,
          expires_at: new Date(Date.now() + 3_600_000),
          metadata: { request: { expires_at: 1, metadata: { psa_checkout_reservation: linkId } } },
        } : active ? {
          expires_at: new Date(Date.now() + 3_600_000),
        } : {
          metadata: {
            payment_intent: intentId,
            expire_state: withdrawn ? 'confirmed' : 'awaiting_checkout_outcome',
          },
        }),
      });
      const providerEvidence: PaymentDetails = {
        paymentId: intentId, status: 'processing', amount: 50_000, currency: 'USD', createdAt: new Date(),
        checkout: {
          sessionId: externalLinkId, url: null, status: 'expired', paymentStatus: 'unpaid',
          metadata: { tenant_id: tenant, invoice_id: invoiceId, payment_link_id: linkId }, intentStatus: 'processing',
        },
      };
      directPayment.linkStatus.mockResolvedValue(active
        ? openCheckout(tenant, invoiceId, externalLinkId, 50_000, url)
        : providerEvidence);
      const settledOutsideCheckout = scenario.startsWith('zero balance');
      if (settledOutsideCheckout || withdrawn) {
        // An unrelated completed Stripe payment on this very invoice neither
        // settles the session nor makes its provider outcome conclusive.
        await payments().insert({
          tenant, payment_id: randomUUID(), invoice_id: invoiceId,
          amount: settledOutsideCheckout ? 50_000 : 1_000, payment_date: host.clock.now(),
          status: 'completed', payment_method: 'stripe', reference_number: 'pi_other',
        });
      }

      const enrollment = withdrawn ? await seedDirectEnrollment(tenant, clientId, profileId!) : null;
      const attemptId = randomUUID();
      if (enrollment) {
        await db('invoice_autopay_attempts').insert({
          tenant, invoice_id: invoiceId, attempt_id: attemptId, billing_profile_id: profileId,
          payment_method_id: enrollment.paymentMethodId, attempt_number: 1, status: 'scheduled',
          scheduled_for: new Date(), amount: 49_000, currency: 'USD', provider_type: 'stripe', idempotency_key: attemptId,
        });
      } else {
        await db('payment_provider_configs').insert({ tenant, provider_type: 'stripe', is_enabled: true });
      }
      const service = await PaymentService.create(tenant);
      const engine = makeEngine();
      const existingPayments = await payments().orderBy('payment_id');
      const syncDue = async () => {
        host.clock.advance(60_001);
        await engine.runTenantSync(tenant);
      };
      if (scenario.endsWith('rollback')) featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
      // One case deliberately keeps the CE worker bridge unavailable while
      // the shared DB can still see durable Stripe evidence.
      if (credit) {
        vi.stubEnv('EDITION', 'enterprise');
        vi.stubEnv('NEXT_PUBLIC_EDITION', 'enterprise');
      }

      for (let retry = 0; retry < 2; retry++) {
        await syncDue();
        if (active) expect(await link()).toMatchObject({ status: 'active', external_link_id: externalLinkId });
        expect(await command()).toMatchObject({
          status: 'held_for_credit', attempt_count: 0, last_error_code: 'automatic_credit_resolution_failed',
        });
        expect((await command()).payload).not.toHaveProperty('amount');
        expect(new Date((await command()).next_attempt_at).getTime()).toBeGreaterThan(host.clock.now().getTime());
        const { coordination_state: coordination, pending_amount_minor: pendingAmount } = await delegation();
        expect(coordination?.initial_credit_resolved).toBeUndefined();
        expect(coordination?.initial_credit_released_to_direct).toBeUndefined();
        expect(pendingAmount).toBeNull();
        expect(await allocations()).toHaveLength(0);
        if (credit) {
          expect(Number((await db('credit_tracking').where({ tenant, credit_id: creditId }).first()).remaining_amount))
            .toBe(credit);
        }
        expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
        if (enrollment) {
          await expect(enrollment.autopay.executeAttempt(attemptId)).rejects.toThrow(/credit resolution/);
        }
        expect(await readRequests(remoteConnectionId)).toHaveLength(0);
        expect(await db('algapay_attempt_reservations').where({ tenant })).toHaveLength(0);
        expect(await db('algapay_command_outbox').where({ tenant }).where('operation', 'like', 'confirmation.%'))
          .toHaveLength(0);
        expect(directPayment.createLink).not.toHaveBeenCalled();
        expect(directPayment.reserveLink).not.toHaveBeenCalled();
        expect(directPayment.charge).not.toHaveBeenCalled();
        expect(await payments().orderBy('payment_id')).toEqual(existingPayments);
      }

      if (creating) {
        vi.stubEnv('EDITION', 'enterprise');
        vi.stubEnv('NEXT_PUBLIC_EDITION', 'enterprise');
        await links().update({ expires_at: new Date(0) });
        directPayment.reserveLink.mockResolvedValueOnce({
          id: externalLinkId, status: 'expired', payment_status: 'unpaid',
        });
      } else if (withdrawn) {
        await postCheckout(tenant, invoiceId, externalLinkId, intentId, 15_000);
      } else if (active) {
        expect(await service.expireActiveLinksForInvoice(invoiceId)).toEqual({ retired: 1, pending: 0 });
      } else {
        directPayment.linkStatus.mockResolvedValue({
          ...providerEvidence, status: 'cancelled',
          checkout: { ...providerEvidence.checkout!, intentStatus: 'canceled' },
        });
      }

      await syncDue();
      await syncDue();
      expect(await link()).toMatchObject({ status: withdrawn ? 'completed' : 'expired' });
      expect(await delegation()).toMatchObject({ coordination_state: { initial_credit_resolved: true } });
      expect((await delegation()).coordination_state.initial_credit_released_to_direct).toBeUndefined();
      expect((await readRequests(remoteConnectionId)).map((request) => request.amount_remaining))
        .toEqual(collectible ? [collectible] : []);
      expect(await allocations()).toHaveLength(0);
      if (credit) {
        expect(Number((await db('credit_tracking').where({ tenant, credit_id: creditId }).first()).remaining_amount))
          .toBe(credit);
      }
      expect(directPayment.reserveLink).toHaveBeenCalledTimes(creating ? 1 : 0);
      if (creating) {
        expect(directPayment.reserveLink).toHaveBeenCalledWith(expect.anything(), linkId, true, expect.any(Function));
      }
      expect(directPayment.createLink).not.toHaveBeenCalled();
      expect(directPayment.charge).not.toHaveBeenCalled();
    });

    it('T022 defers a failed Checkout evidence lookup and recovers other invoices in the same sync', async () => {
      const tenant = await createTenant(db, 'T022 Checkout lookup failure');
      const { remoteConnectionId } = await connectTenant(tenant);
      const blocked = await seedCreditInvoice(tenant, { credit: 0 });
      const ready = await seedCreditInvoice(tenant, { credit: 0 });
      for (const { invoiceId } of [blocked, ready]) {
        await db.transaction((trx) => finalizeInvoiceWithKnex(invoiceId, trx, tenant, null));
      }
      const commands = () => db('algapay_command_outbox').where({
        tenant, operation: ALGAPAY_OPERATION_PAYMENT_REQUEST_PUBLISH,
      });
      await commands().whereRaw("payload->>'invoice_id' = ?", [blocked.invoiceId])
        .update({ next_attempt_at: new Date(0) });
      const engine = makeEngine();
      ownershipFault.checkoutOnce = true;
      try {
        await engine.runTenantSync(tenant);
      } finally {
        ownershipFault.checkoutOnce = false;
      }
      const held = await commands().whereRaw("payload->>'invoice_id' = ?", [blocked.invoiceId]).first();
      expect(held).toMatchObject({ status: 'held_for_credit', last_error_code: 'automatic_credit_resolution_failed' });
      expect(held.payload).not.toHaveProperty('amount');
      expect(await readRequests(remoteConnectionId)).toEqual([expect.objectContaining({ amount: 50_000 })]);

      host.clock.advance(60_001);
      await engine.runTenantSync(tenant);
      expect((await readRequests(remoteConnectionId)).map((request) => request.amount_remaining))
        .toEqual([50_000, 50_000]);
    });

    it.each([
      { status: 'active', outcome: 'unpaid' },
      { status: 'active', outcome: 'unpaid after interrupted intent write' },
      { status: 'active', outcome: 'unpaid after interrupted recovery record' },
      { status: 'expire_pending', outcome: 'partial after interrupted recovery record' },
      { status: 'cancelled', outcome: 'full after interrupted recovery record' },
      { status: 'active', outcome: 'unpaid after lost observation' },
      { status: 'expire_pending', outcome: 'unpaid after lost observation' },
      { status: 'cancelled', outcome: 'unpaid after lost observation' },
      { status: 'expire_pending', outcome: 'partial after interrupted intent write' },
      { status: 'cancelled', outcome: 'full after interrupted intent write' },
      { status: 'active', outcome: 'unpaid with concurrent expiration' },
      { status: 'active', outcome: 'partial with concurrent expiration' },
      { status: 'expire_pending', outcome: 'unpaid' },
      { status: 'completed', outcome: 'partial' },
      { status: 'cancelled', outcome: 'unpaid' },
      { status: 'cancelled', outcome: 'partial' },
      { status: 'cancelled', outcome: 'full' },
      { status: 'cancelled', outcome: 'partial with unrelated invoice payment' },
    ])(
      'T022 recovers a held invoice through scheduled sync alone from $status Checkout ($outcome)',
      async ({ status, outcome }) => {
        vi.stubEnv('EDITION', 'enterprise');
        vi.stubEnv('NEXT_PUBLIC_EDITION', 'enterprise');
        const tenant = await createTenant(db, `T022 scheduled ${status}`);
        const { connectionId, remoteConnectionId } = await connectTenant(tenant);
        const { invoiceId, creditId } = await seedCreditInvoice(tenant, {});
        await db.transaction((trx) => finalizeInvoiceWithKnex(invoiceId, trx, tenant, null));
        await db('payment_provider_configs').insert({ tenant, provider_type: 'stripe', is_enabled: true });
        const { externalLinkId, link } = await seedCheckout(tenant, invoiceId, status);
        const { link_id: linkId, url } = await link();
        const linkRow = () => db('invoice_payment_links').where({ tenant, link_id: linkId });
        const legacy = status === 'cancelled';
        const paid = !outcome.startsWith('unpaid');
        const concurrentExpiration = outcome.endsWith('concurrent expiration');
        const interruptedWrite = outcome.endsWith('interrupted intent write');
        const interruptedJournal = outcome.endsWith('interrupted recovery record');
        const lostObservation = outcome.endsWith('lost observation');
        const interrupted = interruptedWrite || interruptedJournal || lostObservation;
        const amount = outcome.startsWith('partial') ? 15_000 : 50_000;
        const intentId = 'pi_t022_scheduled_backfill';
        await linkRow().update({
          amount, expires_at: new Date(0),
          metadata: legacy ? { replaced: true } : paid ? { expire_state: 'confirmed' } : {},
        });
        const initialLink = await link();
        const unresolvedLink = legacy
          ? { ...initialLink, credit_recovery_checkout: { session_id: externalLinkId, payment_intent: null } }
          : initialLink;
        const evidence: PaymentDetails = {
          paymentId: paid ? intentId : externalLinkId,
          status: paid ? 'succeeded' : 'cancelled',
          amount, currency: 'USD', createdAt: host.clock.now(),
          checkout: {
            sessionId: externalLinkId, url: null,
            status: paid ? 'complete' : 'expired',
            paymentStatus: paid ? 'paid' : 'unpaid',
            metadata: { tenant_id: tenant, invoice_id: invoiceId, psa_checkout_reservation: linkId },
            ...(paid ? { intentStatus: 'succeeded' } : {}),
          },
        };
        const syncDue = async () => {
          host.clock.advance(60_001);
          await makeEngine().runTenantSync(tenant);
        };
        const allocations = () => db('credit_allocations').where({ tenant, invoice_id: invoiceId });
        const tracking = () => db('credit_tracking').where({ tenant, credit_id: creditId }).first();
        const commands = () => db('algapay_command_outbox').where({
          tenant, connection_id: connectionId, operation: ALGAPAY_OPERATION_PAYMENT_REQUEST_PUBLISH,
        });
        const payments = () => db('invoice_payments').where({ tenant, invoice_id: invoiceId });
        const expectHeld = async () => {
          const command = await commands().first();
          expect(command).toMatchObject({ status: 'held_for_credit', attempt_count: 0 });
          expect(command.payload).not.toHaveProperty('amount');
          expect(await allocations()).toHaveLength(0);
          expect(Number((await tracking()).remaining_amount)).toBe(5_000);
          expect(await readRequests(remoteConnectionId)).toHaveLength(0);
          expect(await db('algapay_attempt_reservations').where({ tenant })).toHaveLength(0);
          expect(directPayment.expireLink).not.toHaveBeenCalled();
          expect(directPayment.createLink).not.toHaveBeenCalled();
          expect(directPayment.charge).not.toHaveBeenCalled();
          expect(await resolveInitialInvoiceEmailBalance(db, tenant, invoiceId))
            .toMatchObject({ held: true, reason: 'algapay-credit-resolution-pending' });
          expect(await resolveInvoiceCollectionOwner({ tenantId: tenant, invoiceId, purpose: 'autopay', knex: db }))
            .toMatchObject({ reason: 'credit-held' });
        };

        directPayment.linkStatus.mockRejectedValueOnce(new Error('Stripe unavailable'));
        await syncDue();
        expect(directPayment.linkStatus).toHaveBeenCalledExactlyOnceWith(externalLinkId);
        await expectHeld();
        expect(await link()).toEqual(unresolvedLink);
        directPayment.linkStatus.mockReset();

        const checkout = evidence.checkout!;
        const metadata = checkout.metadata!;
        const sibling = await seedDraftInvoice(tenant);
        for (const mismatch of [
          { ...checkout, sessionId: 'cs_other' },
          { ...checkout, metadata: { ...metadata, tenant_id: randomUUID() } },
          { ...checkout, metadata: { ...metadata, invoice_id: sibling.invoiceId } },
          { ...checkout, metadata: { ...metadata, psa_checkout_reservation: randomUUID() } },
          { ...checkout, metadata: { ...metadata, payment_link_id: randomUUID() } },
          { ...checkout, paymentStatus: paid ? 'unpaid' : 'paid' } as const,
        ]) {
          directPayment.linkStatus.mockResolvedValue({ ...evidence, checkout: mismatch });
          await syncDue();
          await expectHeld();
          expect(await link()).toEqual(unresolvedLink);
        }
        directPayment.linkStatus.mockResolvedValue(openCheckout(tenant, invoiceId, externalLinkId, amount, url));
        await syncDue();
        await expectHeld();
        expect(await link()).toEqual(unresolvedLink);

        directPayment.linkStatus.mockResolvedValue(null);
        await syncDue();
        await expectHeld();
        const processingEvidence: PaymentDetails = {
          ...evidence, status: 'processing', paymentId: intentId,
          checkout: { ...checkout, intentStatus: 'processing' },
        };
        directPayment.linkStatus.mockImplementationOnce(async () => {
          if (concurrentExpiration) {
            await linkRow().update({
              status: 'expire_pending',
              metadata: { expire_state: 'pending', stale_balance: true, current_balance: 45_000 },
            });
          }
          return processingEvidence;
        });
        if (interrupted) {
          // Fail either write independently or both writes in the same pass.
          // Only the reservation preceding the Stripe lookup survives both faults.
          const faults = [
            { table: 'payment_webhook_events', enabled: interruptedJournal || lostObservation,
              observation: "NEW.event_data #>> '{data,object,payment_intent}'" },
            { table: 'invoice_payment_links', enabled: interruptedWrite || lostObservation,
              observation: "COALESCE(NEW.metadata->>'payment_intent', NEW.credit_recovery_checkout->>'payment_intent')" },
          ].filter((fault) => fault.enabled);
          await db.raw(`
            CREATE FUNCTION fail_scheduled_checkout_intent() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN RAISE EXCEPTION 'interrupted scheduled Checkout intent write'; END; $$;
            ${faults.map(({ table, observation }) => `
              CREATE TRIGGER fail_scheduled_checkout_intent AFTER UPDATE ON ${table}
              FOR EACH ROW WHEN ((${observation}) = 'pi_t022_scheduled_backfill')
              EXECUTE FUNCTION fail_scheduled_checkout_intent();
            `).join('')}
          `);
          try {
            await syncDue();
            expect(await commands().first()).toMatchObject({
              last_error_code: 'automatic_credit_resolution_failed',
            });
          } finally {
            await db.raw('DROP FUNCTION fail_scheduled_checkout_intent() CASCADE');
          }
        } else {
          await syncDue();
        }
        await expectHeld();
        const expectObserved = async () => {
          expect(await link()).toMatchObject(legacy
            ? { credit_recovery_checkout: { session_id: externalLinkId, payment_intent: intentId } }
            : {
              status: 'expire_pending',
              metadata: {
                payment_intent: intentId,
                ...(concurrentExpiration ? { stale_balance: true, current_balance: 45_000 } : {}),
              },
            });
        };
        if (status !== 'completed') {
          // Check the hold on a fresh pass even if the first worker dropped the observation.
          if (!interruptedWrite && !lostObservation) await expectObserved();
          directPayment.linkStatus.mockResolvedValue({
            ...evidence, paymentId: externalLinkId, status: 'cancelled',
            checkout: { ...checkout, status: 'expired', paymentStatus: 'unpaid', intentStatus: undefined },
          });
          featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
          for (let pass = 0; pass < 2; pass++) {
            await syncDue();
            await expectHeld();
            if (!interruptedWrite && !lostObservation) await expectObserved();
          }
          // A cancellation cannot supply its own proof of the original intent.
          directPayment.linkStatus.mockResolvedValue({
            ...evidence, paymentId: 'pi_other', status: 'cancelled',
            checkout: { ...checkout, status: 'expired', paymentStatus: 'unpaid', intentStatus: 'canceled' },
          });
          await syncDue();
          await expectHeld();
          if (lostObservation) {
            directPayment.linkStatus.mockResolvedValueOnce(processingEvidence);
            await syncDue();
            await expectHeld();
            await expectObserved();
          } else if (!interruptedWrite) {
            await expectObserved();
          }
        }
        expect(await payments()).toEqual([]);

        let acquiredInvoiceLock = false;
        directPayment.linkStatus.mockImplementation(async () => {
          await db.transaction(async (trx) => {
            await trx('invoices').where({ tenant, invoice_id: invoiceId }).forUpdate().noWait().first();
          });
          acquiredInvoiceLock = true;
          if (paid && interrupted) {
            return {
              ...evidence, paymentId: externalLinkId, status: 'cancelled',
              checkout: { ...checkout, status: 'expired', paymentStatus: 'unpaid', intentStatus: undefined },
            };
          }
          return paid ? evidence : {
            ...evidence, paymentId: intentId, checkout: { ...checkout, intentStatus: 'canceled' },
          };
        });
        await syncDue();
        const unrelated = outcome === 'partial with unrelated invoice payment' ? 1_000 : 0;
        if (paid) {
          if (!interrupted) {
            expect(await link()).toMatchObject({
              status: 'completed', external_link_id: externalLinkId,
              ...(legacy ? { completed_at: expect.any(Date) } : {}),
              metadata: { expire_state: 'confirmed', payment_intent: intentId },
            });
          }
          await expectHeld();
          await db('invoice_payments').insert({
            tenant, invoice_id: sibling.invoiceId, payment_id: randomUUID(), amount,
            payment_method: 'stripe', reference_number: intentId, status: 'completed',
          });
          await syncDue();
          await expectHeld();
          const { PaymentService } = await import('../../../../ee/server/src/lib/payments/PaymentService');
          const service = await PaymentService.create(tenant);
          if (unrelated) {
            expect(await service.processWebhookEvent({
              eventId: 'evt_unrelated', eventType: 'checkout.session.completed', provider: 'stripe',
              payload: {}, invoiceId, externalLinkId: 'cs_unrelated', paymentIntentId: 'pi_unrelated',
              amount: unrelated, currency: 'USD', status: 'succeeded',
            })).toMatchObject({ success: true, paymentRecorded: true });
            await syncDue();
            await expectHeld();
          }
          expect(await service.processWebhookEvent({
            eventId: `evt_${intentId}`,
            eventType: interrupted ? 'payment_intent.succeeded' : 'checkout.session.completed',
            provider: 'stripe', payload: {}, invoiceId,
            ...(interrupted ? {} : { externalLinkId }),
            paymentIntentId: intentId, amount, currency: 'USD', status: 'succeeded',
          })).toMatchObject({ success: true, paymentRecorded: true });
        } else {
          expect(await link()).toMatchObject({ status: 'expired', external_link_id: externalLinkId });
        }

        await syncDue();
        await syncDue();
        expect(acquiredInvoiceLock).toBe(true);
        expect(directPayment.linkStatus).toHaveBeenCalledWith(externalLinkId);
        expect(directPayment.reserveLink).not.toHaveBeenCalled();
        expect(directPayment.charge).not.toHaveBeenCalled();
        const settled = paid && amount === 50_000;
        expect((await allocations()).map((row) => Number(row.amount))).toEqual(settled ? [] : [5_000]);
        expect(Number((await tracking()).remaining_amount)).toBe(settled ? 5_000 : 0);
        expect((await payments()).map((row) => Number(row.amount)).sort((a, b) => a - b))
          .toEqual(paid ? (unrelated ? [unrelated, amount] : [amount]) : []);
        const balance = settled ? 0 : 45_000 - (paid ? amount : 0) - unrelated;
        expect(await commands()).toEqual([expect.objectContaining({
          status: settled ? 'cancelled' : 'succeeded',
          ...(settled ? {} : { payload: expect.objectContaining({ amount: balance }) }),
        })]);
        expect(await readRequests(remoteConnectionId)).toEqual(balance ? [
          expect.objectContaining({ amount: balance, amount_remaining: balance }),
        ] : []);
      },
    );

    it.each([
      'replacement session', 'intervening intent', 'legacy replacement marker',
      'legacy status', 'legacy payment intent', 'legacy session identity',
      'processing replacement session', 'processing intervening intent', 'legacy processing session identity',
    ] as const)(
      'T022 ignores stale scheduled Stripe evidence after a concurrent change (%s)',
      async (race) => {
        vi.stubEnv('EDITION', 'enterprise');
        vi.stubEnv('NEXT_PUBLIC_EDITION', 'enterprise');
        const tenant = await createTenant(db, `T022 ${race}`);
        const { connectionId, remoteConnectionId } = await connectTenant(tenant);
        const { invoiceId, creditId } = await seedCreditInvoice(tenant, {});
        await db.transaction((trx) => finalizeInvoiceWithKnex(invoiceId, trx, tenant, null));
        await db('payment_provider_configs').insert({ tenant, provider_type: 'stripe', is_enabled: true });
        const legacy = race.startsWith('legacy');
        const processing = race.includes('processing');
        const unpaid = race !== 'intervening intent';
        const status = legacy ? 'cancelled' : unpaid ? 'expire_pending' : 'completed';
        const { externalLinkId, link } = await seedCheckout(tenant, invoiceId, status);
        const { link_id: linkId } = await link();
        const row = () => db('invoice_payment_links').where({ tenant, link_id: linkId });
        if (legacy) await row().update({ metadata: { replaced: true } });
        if (!unpaid) await row().update({ metadata: { expire_state: 'confirmed' } });
        const newerState = {
          'replacement session': { external_link_id: 'cs_replacement' },
          'intervening intent': { metadata: { expire_state: 'confirmed', payment_intent: 'pi_intervening' } },
          'legacy replacement marker': { metadata: { replaced: false } },
          'legacy status': { status: 'expire_pending' },
          'legacy payment intent': { metadata: { replaced: true, payment_intent: 'pi_intervening' } },
          'legacy session identity': { external_link_id: 'cs_replacement' },
          'processing replacement session': { external_link_id: 'cs_replacement' },
          'processing intervening intent': { metadata: { payment_intent: 'pi_intervening' } },
          'legacy processing session identity': { external_link_id: 'cs_replacement', metadata: { payment_intent: 'pi_replacement' } },
        }[race]!;
        const staleEvidence: PaymentDetails = {
          paymentId: processing || !unpaid ? 'pi_old_response' : externalLinkId,
          status: processing ? 'processing' : unpaid ? 'cancelled' : 'succeeded',
          amount: 50_000, currency: 'USD', createdAt: host.clock.now(),
          checkout: {
            sessionId: externalLinkId,
            status: unpaid ? 'expired' : 'complete',
            paymentStatus: unpaid ? 'unpaid' : 'paid',
            metadata: { tenant_id: tenant, invoice_id: invoiceId, payment_link_id: linkId },
            ...(processing ? { intentStatus: 'processing' } : unpaid ? {} : { intentStatus: 'succeeded' }),
          },
        };
        directPayment.linkStatus.mockImplementationOnce(async () => {
          await row().update(newerState);
          return staleEvidence;
        });
        const commands = () => db('algapay_command_outbox').where({
          tenant, connection_id: connectionId, operation: ALGAPAY_OPERATION_PAYMENT_REQUEST_PUBLISH,
        });
        const allocations = () => db('credit_allocations').where({ tenant, invoice_id: invoiceId });
        const credit = () => db('credit_tracking').where({ tenant, credit_id: creditId }).first();
        const expectHeld = async () => {
          const command = await commands().first();
          expect(command).toMatchObject({ status: 'held_for_credit', attempt_count: 0 });
          expect(command.payload).not.toHaveProperty('amount');
          expect(await allocations()).toHaveLength(0);
          expect(Number((await credit()).remaining_amount)).toBe(5_000);
          expect(await readRequests(remoteConnectionId)).toHaveLength(0);
          expect(await db('algapay_attempt_reservations').where({ tenant })).toHaveLength(0);
          expect(await db('algapay_command_outbox').where({ tenant }).where('operation', 'like', 'confirmation.%'))
            .toHaveLength(0);
          expect(directPayment.createLink).not.toHaveBeenCalled();
          expect(directPayment.reserveLink).not.toHaveBeenCalled();
          expect(directPayment.charge).not.toHaveBeenCalled();
          expect(await resolveInitialInvoiceEmailBalance(db, tenant, invoiceId))
            .toMatchObject({ held: true, reason: 'algapay-credit-resolution-pending' });
        };

        await makeEngine().runTenantSync(tenant);
        expect(directPayment.linkStatus).toHaveBeenCalledExactlyOnceWith(externalLinkId);
        expect(await row().first()).toMatchObject({
          status, ...newerState,
          credit_recovery_checkout: legacy ? {
            session_id: externalLinkId, payment_intent: processing ? 'pi_old_response' : null,
          } : null,
        });
        await expectHeld();

        const syncDue = async () => {
          host.clock.advance(60_001);
          await makeEngine().runTenantSync(tenant);
        };
        if (race === 'legacy session identity') {
          directPayment.linkStatus.mockClear().mockResolvedValue(staleEvidence);
          await syncDue();
          // The fresh read resolves the captured session without changing the replacement.
          expect(directPayment.linkStatus).toHaveBeenCalledExactlyOnceWith(externalLinkId);
          expect(await row().first()).toMatchObject({
            status, ...newerState, credit_recovery_checkout: null,
          });
          await expectHeld();
          directPayment.linkStatus.mockClear().mockResolvedValue(null);
          await syncDue();
          expect(directPayment.linkStatus).toHaveBeenCalledExactlyOnceWith(newerState.external_link_id);
          await expectHeld();
        }
        if (race !== 'legacy replacement marker') return;

        featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
        directPayment.linkStatus.mockClear().mockResolvedValue(
          openCheckout(tenant, invoiceId, externalLinkId, 50_000, (await link()).url),
        );
        await syncDue();
        expect.soft(directPayment.linkStatus).toHaveBeenCalledExactlyOnceWith(externalLinkId);
        await expectHeld();

        directPayment.linkStatus.mockClear().mockRejectedValueOnce(new Error('Stripe unavailable'));
        await syncDue();
        expect(directPayment.linkStatus).toHaveBeenCalledExactlyOnceWith(externalLinkId);
        await expectHeld();
        expect(await row().first()).toMatchObject({ status: 'cancelled', ...newerState });

        directPayment.linkStatus.mockClear().mockResolvedValue(staleEvidence);
        await syncDue();
        expect(directPayment.linkStatus).toHaveBeenCalledExactlyOnceWith(externalLinkId);
        expect(await link()).toMatchObject({
          status: 'expired', external_link_id: externalLinkId, credit_recovery_checkout: null,
        });
        await syncDue();
        expect(directPayment.linkStatus).toHaveBeenCalledTimes(1);
        expect((await allocations()).map((allocation) => Number(allocation.amount))).toEqual([5_000]);
        expect(Number((await credit()).remaining_amount)).toBe(0);
        expect(await commands()).toEqual([expect.objectContaining({
          status: 'succeeded', payload: expect.objectContaining({ amount: 45_000 }),
        })]);
        expect(await readRequests(remoteConnectionId)).toEqual([
          expect.objectContaining({ amount: 45_000, amount_remaining: 45_000 }),
        ]);
        expect(directPayment.charge).not.toHaveBeenCalled();
      },
    );

    it.each([false, true])(
      'T022 publishes the gross amount with auto-apply disabled after cancelled Checkout (replaced %s)',
      async (replaced) => {
        vi.stubEnv('EDITION', 'enterprise');
        vi.stubEnv('NEXT_PUBLIC_EDITION', 'enterprise');
        const tenant = await createTenant(db, 'T022 cancelled Checkout without automatic credit');
        const { connectionId, remoteConnectionId } = await connectTenant(tenant);
        const { invoiceId, creditId } = await seedCreditInvoice(tenant, {});
        await db.transaction((trx) => finalizeInvoiceWithKnex(invoiceId, trx, tenant, null));
        await db('default_billing_settings').insert({ tenant, credit_auto_apply_enabled: false });
        await db('payment_provider_configs').insert({ tenant, provider_type: 'stripe', is_enabled: true });
        const { externalLinkId, link } = await seedCheckout(tenant, invoiceId, 'cancelled');
        if (replaced) {
          await db('invoice_payment_links').where({ tenant, external_link_id: externalLinkId })
            .update({ metadata: { replaced: 'true' } });
        }
        directPayment.linkStatus.mockResolvedValue({
          paymentId: externalLinkId, status: 'cancelled', amount: 50_000, currency: 'USD', createdAt: host.clock.now(),
          checkout: {
            sessionId: externalLinkId, status: 'expired', paymentStatus: 'unpaid',
            metadata: { tenant_id: tenant, invoice_id: invoiceId },
          },
        });
        await makeEngine().runTenantSync(tenant);
        expect(directPayment.linkStatus).toHaveBeenCalledTimes(replaced ? 1 : 0);
        expect(await link()).toMatchObject({ status: replaced ? 'expired' : 'cancelled' });
        expect(await db('credit_allocations').where({ tenant, invoice_id: invoiceId })).toEqual([]);
        expect(Number((await db('credit_tracking').where({ tenant, credit_id: creditId }).first()).remaining_amount))
          .toBe(5_000);
        expect(await db('algapay_command_outbox').where({
          tenant, connection_id: connectionId, operation: ALGAPAY_OPERATION_PAYMENT_REQUEST_PUBLISH,
        })).toEqual([expect.objectContaining({ status: 'succeeded', payload: expect.objectContaining({ amount: 50_000 }) })]);
        expect(await readRequests(remoteConnectionId)).toEqual([expect.objectContaining({ amount: 50_000 })]);
      },
    );

    it.each(['definitive closure', 'confirmed posting'])('T022 holds credit behind gross Checkout until %s', async (outcome) => {
      const { PaymentService } = await import('../../../../ee/server/src/lib/payments/PaymentService');
      const tenant = await createTenant(db, 'T022 gross Checkout');
      const { connectionId, remoteConnectionId } = await connectTenant(tenant, {
        enabledCapabilities: { card: true, autopay: true },
      });
      const { invoiceId, clientId, profileId, creditId } = await seedCreditInvoice(tenant, { profile: true });
      await seedAutopayAuthorization(tenant, connectionId, clientId, profileId!);
      await db.transaction((trx) => finalizeInvoiceWithKnex(invoiceId, trx, tenant, null));
      await db('payment_provider_configs').insert({ tenant, provider_type: 'stripe', is_enabled: true });
      const { externalLinkId, link } = await seedCheckout(tenant, invoiceId, 'expire_pending');
      await db('invoice_payment_links').where({ tenant, external_link_id: externalLinkId }).update({ amount: 50_000 });
      const service = await PaymentService.create(tenant);
      const engine = makeEngine();
      const assertCreditHeld = async () => {
        await engine.runTenantSync(tenant);
        expect(await db('algapay_command_outbox').where({ tenant, connection_id: connectionId }).first())
          .toMatchObject({ status: 'held_for_credit' });
        expect(await db('credit_allocations').where({ tenant, invoice_id: invoiceId })).toHaveLength(0);
        expect(Number((await db('invoices').where({ tenant, invoice_id: invoiceId }).first()).credit_applied)).toBe(0);
        expect(await readRequests(remoteConnectionId)).toHaveLength(0);
      };

      featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
      await assertCreditHeld();
      if (outcome === 'confirmed posting') {
        reportPaidCheckout(tenant, invoiceId, externalLinkId, 'pi_t022_gross', 50_000);
        await service.expireActiveLinksForInvoice(invoiceId);
        expect(await link()).toMatchObject({ status: 'completed' });
        host.clock.advance(60_001);
        await assertCreditHeld();
        await postCheckout(tenant, invoiceId, externalLinkId, 'pi_t022_gross', 50_000);
      } else {
        await service.expireActiveLinksForInvoice(invoiceId);
        expect(await link()).toMatchObject({ status: 'expired' });
      }

      host.clock.advance(60_001);
      await engine.runTenantSync(tenant);
      await engine.runTenantSync(tenant);
      expect(directPayment.charge).not.toHaveBeenCalled();
      const allocation = await db('credit_allocations').where({ tenant, invoice_id: invoiceId });
      const credit = await db('credit_tracking').where({ tenant, credit_id: creditId }).first();
      if (outcome === 'confirmed posting') {
        expect(allocation).toHaveLength(0);
        expect(Number(credit.remaining_amount)).toBe(5_000);
        expect(await readRequests(remoteConnectionId)).toHaveLength(0);
        expect(await db('invoices').where({ tenant, invoice_id: invoiceId }).first()).toMatchObject({ status: 'paid' });
      } else {
        expect(allocation).toHaveLength(1);
        expect(Number(credit.remaining_amount)).toBe(0);
        expect(await readRequests(remoteConnectionId)).toEqual([expect.objectContaining({ amount: 45_000 })]);
      }
    });

    it.each(['checkout expiration', 'Stripe initialization'])('T022 retries preflight on the same attempt after a transient failure in %s', async (stage) => {
      const { PaymentService } = await import('../../../../ee/server/src/lib/payments/PaymentService');
      const { tenant, autopay, invoiceId } = await seedHeldDirectInvoice();
      await makeEngine().runTenantSync(tenant);
      const prepared = await autopay.prepareInvoiceAutopay(invoiceId);
      if (!('attemptId' in prepared)) throw new Error(prepared.reason);
      const { attemptId } = prepared;
      const attempt = db('invoice_autopay_attempts').where({ tenant, attempt_id: attemptId });
      const expire = vi.spyOn(PaymentService.prototype, 'expireActiveLinksForInvoice');
      const preflight = stage === 'checkout expiration' ? expire : directPayment.prepareCharge;
      preflight.mockRejectedValueOnce(new Error('Synthetic preflight failure'));
      try {
        await expect(autopay.executeAttempt(attemptId)).rejects.toThrow('Synthetic preflight failure');
        expect.soft(await attempt.clone().first()).toMatchObject({ status: stage === 'checkout expiration' ? 'scheduled' : 'processing', payment_intent_id: null });
        expect(directPayment.charge).not.toHaveBeenCalled();
        expect(await autopay.executeAttempt(attemptId)).toEqual({ status: 'succeeded' });
        expect(directPayment.charge).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ attemptId, amount: 45_000 }));
        expect(await attempt.clone().first()).toMatchObject({ status: 'succeeded', amount: 45_000 });
      } finally {
        expire.mockRestore();
      }
    });

    it('T022 skips submission when the attempt becomes terminal during preflight', async () => {
      const { PaymentService } = await import('../../../../ee/server/src/lib/payments/PaymentService');
      const { tenant, invoiceId, autopay } = await seedHeldDirectInvoice();
      await makeEngine().runTenantSync(tenant);
      const prepared = await autopay.prepareInvoiceAutopay(invoiceId);
      if (!('attemptId' in prepared)) throw new Error(prepared.reason);
      const attempt = db('invoice_autopay_attempts').where({ tenant, attempt_id: prepared.attemptId });
      const recordedOutcome = { status: 'succeeded', amount: 44_000, payment_intent_id: 'pi_t022_already_recorded' };
      const expire = vi.spyOn(PaymentService.prototype, 'expireActiveLinksForInvoice').mockImplementationOnce(async () => {
        await attempt.clone().update(recordedOutcome);
        return { retired: 0, pending: 0 };
      });
      try {
        expect(await autopay.executeAttempt(prepared.attemptId)).toEqual({ status: 'succeeded' });
        expect(await attempt.first()).toMatchObject(recordedOutcome);
        expect(directPayment.charge).not.toHaveBeenCalled();
      } finally {
        expire.mockRestore();
      }
    });

    it('T022 skips submission when credit recovery consent is revoked during preflight', async () => {
      const { tenant, invoiceId, autopay, profileId } = await seedHeldDirectInvoice();
      await makeEngine().runTenantSync(tenant);
      const prepared = await autopay.prepareInvoiceAutopay(invoiceId);
      if (!('attemptId' in prepared)) throw new Error(prepared.reason);
      directPayment.prepareCharge.mockImplementationOnce(async () => {
        await autopay.disenroll(profileId!, 'test_revoked', null);
        return undefined;
      });

      expect(await autopay.executeAttempt(prepared.attemptId)).toEqual({ status: 'cancelled', reason: 'no_chargeable_method' });
      expect(await db('invoice_autopay_attempts').where({ tenant, attempt_id: prepared.attemptId }).first())
        .toMatchObject({ status: 'cancelled', payment_intent_id: null });
      expect(directPayment.charge).not.toHaveBeenCalled();
    });

    it.each(['revoked', 'different card', 'same card', 'replaced after discovery', 'legacy marker'])(
      'T022 never confers exceptional eligibility on a %s enrollment',
      async (scenario) => {
        const { tenant, remoteConnectionId, invoiceId, profileId, autopay, paymentMethodId, createCard, enroll } =
          await seedHeldDirectInvoice();
        await makeEngine().runTenantSync(tenant);
        expect(await autopay.listAutopayReconcileWork()).toEqual([{ invoiceId, hasOpenAttempt: false }]);

        if (scenario === 'legacy marker') {
          await db('invoices').where({ tenant, invoice_id: invoiceId })
            .update({ finalized_at: db.raw("now() - interval '8 days'") });
          await db('billing_profile_autopay').where({ tenant, billing_profile_id: profileId })
            .update({ authorized_at: db.raw("now() - interval '9 days'") });
          await db('algapay_invoice_delegations').where({ tenant, invoice_id: invoiceId }).update({
            coordination_state: {
              initial_credit_resolved: true,
              initial_credit_released_to_direct: true,
              initial_credit_released_to_direct_autopay: true,
            },
          });
        } else {
          await autopay.disenroll(profileId!, 'test_revoked', null);
          if (scenario !== 'revoked') {
            await enroll(scenario === 'same card' ? paymentMethodId : await createCard());
          }
        }

        if (scenario !== 'replaced after discovery') {
          expect.soft(await autopay.listAutopayReconcileWork()).toEqual([]);
        }
        expect.soft(await autopay.prepareInvoiceAutopay(invoiceId)).toMatchObject({ status: 'skip' });
        expect(await db('invoice_autopay_attempts').where({ tenant, invoice_id: invoiceId })).toHaveLength(0);
        expect(directPayment.charge).not.toHaveBeenCalled();
        expect(await readRequests(remoteConnectionId)).toHaveLength(0);
      },
    );

    it.each(['scheduled', 'processing'])('T022 executes ordinary %s direct autopay with no edition and the flag off', async (status) => {
      const tenant = await createTenant(db, 'T022 ordinary worker autopay');
      const clientId = await createClient(db, tenant, 'T022 ordinary client');
      const profileId = await seedBillingProfile(tenant, clientId);
      const { autopay, paymentMethodId } = await seedDirectEnrollment(tenant, clientId, profileId);
      const { invoiceId } = await seedDraftInvoice(tenant, { clientId, billingProfileId: profileId, totalAmount: 50_000 });
      featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
      await finalizeInvoiceWithKnex(invoiceId, db, tenant, null, {
        skipAutoApply: true, finalizedAt: new Date().toISOString(),
      });
      expect(await db('algapay_invoice_delegations').where({ tenant, invoice_id: invoiceId })).toHaveLength(0);
      expect(await db('algapay_billing_profile_authorizations').where({ tenant })).toHaveLength(0);

      vi.stubEnv('EDITION', undefined);
      vi.stubEnv('NEXT_PUBLIC_EDITION', undefined);
      try {
        expect(await resolveInvoiceCollectionOwner({ tenantId: tenant, invoiceId, purpose: 'autopay', knex: db }))
          .toEqual({ owner: 'none', reason: 'direct-assumed' });
        expect(await autopay.listAutopayReconcileWork()).toEqual([{ invoiceId, hasOpenAttempt: false }]);
        const prepared = await autopay.prepareInvoiceAutopay(invoiceId);
        if (!('attemptId' in prepared)) throw new Error(prepared.reason);
        const attempt = db('invoice_autopay_attempts').where({ tenant, attempt_id: prepared.attemptId });
        const { idempotency_key: idempotencyKey } = await attempt.clone().first('idempotency_key');
        if (status === 'processing') await attempt.clone().update({ status });
        expect(await autopay.executeAttempt(prepared.attemptId)).toEqual({ status: 'succeeded' });
        expect(directPayment.charge).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          amount: 50_000, paymentMethodId: `pm_${paymentMethodId}`, idempotencyKey,
        }));
        expect(await autopay.listAutopayReconcileWork()).toEqual([]);
        const payments = await db('invoice_payments').where({ tenant, invoice_id: invoiceId });
        expect(payments.map((row) => Number(row.amount))).toEqual([50_000]);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('T022 does not submit a scheduled deferred charge after same-card reauthorization', async () => {
      const { tenant, invoiceId, profileId, autopay, paymentMethodId, enroll } = await seedHeldDirectInvoice();
      await makeEngine().runTenantSync(tenant);
      const attempt = await autopay.prepareInvoiceAutopay(invoiceId);
      if (!('attemptId' in attempt)) throw new Error(attempt.reason);
      await autopay.disenroll(profileId!, 'test_revoked', null);
      await enroll(paymentMethodId);
      expect(await autopay.executeAttempt(attempt.attemptId)).toEqual({ status: 'cancelled', reason: 'no_chargeable_method' });
      expect(directPayment.charge).not.toHaveBeenCalled();
    });

    it.each([true, false])('T022 preserves direct ownership without charging for late enrollment (flag %s)', async (enabled) => {
      const { AutopayService } = await import('../../../../ee/server/src/lib/payments/AutopayService');

      const tenant = await createTenant(db, 'T022 late direct mandate');
      authContext.tenant = tenant;
      const { connectionId, remoteConnectionId } = await connectTenant(tenant, {
        enabledCapabilities: { card: true, autopay: true },
      });
      const { invoiceId, clientId, profileId } = await seedCreditInvoice(tenant, { profile: true });
      await seedAutopayAuthorization(tenant, connectionId, clientId, profileId!);
      const engine = makeEngine();
      const autopay = await AutopayService.create(tenant);
      const owner = () => resolveInvoiceCollectionOwner({
        tenantId: tenant, invoiceId, purpose: 'autopay', knex: db,
      });
      const attempts = () => db('invoice_autopay_attempts').where({ tenant, invoice_id: invoiceId });
      const allocations = () => db('credit_allocations').where({ tenant, invoice_id: invoiceId });

      // Leave the committed hold behind as an interrupted finalizer would.
      await db.transaction((trx) => finalizeInvoiceWithKnex(invoiceId, trx, tenant, null));
      await db('invoices').where({ tenant, invoice_id: invoiceId })
        .update({ finalized_at: db.raw("now() - interval '8 days'") });
      const ordinary = await seedDraftInvoice(tenant, { clientId, billingProfileId: profileId });
      featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
      try {
        await finalizeInvoiceWithKnex(ordinary.invoiceId, db, tenant, null, { skipAutoApply: true });
      } finally {
        featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, true);
      }
      expect(await engine.dispatchOutbox(tenant, connectionId)).toMatchObject({ claimed: 0 });
      expect(await autopay.prepareInvoiceAutopay(invoiceId)).toEqual({ status: 'skip', reason: 'not_direct_owner' });
      expect(await readRequests(remoteConnectionId)).toHaveLength(0);
      expect(await allocations()).toHaveLength(0);

      const paymentMethodId = randomUUID();
      await db('payment_provider_configs').insert({
        tenant, provider_type: 'stripe', is_enabled: true, settings: { autopayEnabled: true },
      });
      await db('payment_methods').insert({
        tenant, client_id: clientId, billing_profile_id: profileId,
        payment_method_id: paymentMethodId, type: 'credit_card', last4: '4242',
        provider_type: 'stripe', status: 'active',
        external_customer_id: 'cus_t022', external_payment_method_id: 'pm_t022',
      });
      await autopay.enroll(profileId!, paymentMethodId, {
        userId: null, source: 'client_portal', consentTextVersion: '1',
      });
      const [mandate, finalizedInvoice] = await Promise.all([
        db('billing_profile_autopay').where({ tenant }).first('authorized_at'),
        db('invoices').where({ tenant, invoice_id: invoiceId }).first('finalized_at'),
      ]);
      expect(new Date(mandate.authorized_at).getTime()).toBeGreaterThan(new Date(finalizedInvoice.finalized_at).getTime());
      expect(await owner()).toMatchObject({ owner: 'algapay' });
      expect(await autopay.prepareInvoiceAutopay(invoiceId)).toEqual({ status: 'skip', reason: 'not_direct_owner' });
      expect(await autopay.listAutopayReconcileWork()).toEqual([]);
      expect(await attempts()).toHaveLength(0);
      expect(directPayment.charge).not.toHaveBeenCalled();

      featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, enabled);
      await engine.runTenantSync(tenant);
      expect(await owner()).toMatchObject({ owner: 'direct' });
      expect(await autopay.listAutopayReconcileWork()).toEqual([]);
      expect(await readRequests(remoteConnectionId)).toHaveLength(0);
      expect(await db('algapay_attempt_reservations').where({ tenant })).toHaveLength(0);
      expect(await db('algapay_command_outbox').where({ tenant })).toEqual([
        expect.objectContaining({ status: 'cancelled', attempt_count: 0 }),
      ]);

      expect(await autopay.prepareInvoiceAutopay(invoiceId)).toEqual({
        status: 'skip', reason: 'enrollment_not_eligible',
      });
      await engine.runTenantSync(tenant);
      expect(await attempts()).toHaveLength(0);
      expect(directPayment.charge).not.toHaveBeenCalled();
      await expectCheckoutLedger(tenant, invoiceId, []);
      expect((await allocations()).map((row) => Number(row.amount))).toEqual([5_000]);
      expect(await readRequests(remoteConnectionId)).toHaveLength(0);
      expect(await db('billing_profile_autopay').where({ tenant }).first()).toMatchObject({ is_enabled: true });
    });

    it('keeps AlgaPay exclusive when a direct mandate appears after credit recovery commits', async () => {
      const { AutopayService } = await import('../../../../ee/server/src/lib/payments/AutopayService');

      const tenant = await createTenant(db, 'T022 mandate after release');
      const { connectionId, remoteConnectionId } = await connectTenant(tenant, {
        enabledCapabilities: { card: true },
      });
      const { invoiceId, clientId, profileId } = await seedCreditInvoice(tenant, { profile: true });
      await db.transaction((trx) => finalizeInvoiceWithKnex(invoiceId, trx, tenant, null));
      await recoverAlgaPayInvoiceCredit(db, tenant, host.clock.now());

      await db('billing_profile_autopay').insert({
        tenant, client_id: clientId, billing_profile_id: profileId, is_enabled: true,
      });
      const autopay = await AutopayService.create(tenant);
      const engine = makeEngine();
      expect(await autopay.prepareInvoiceAutopay(invoiceId)).toEqual({ status: 'skip', reason: 'not_direct_owner' });
      expect(await engine.dispatchOutbox(tenant, connectionId)).toMatchObject({ succeeded: 1 });
      expect(await autopay.prepareInvoiceAutopay(invoiceId)).toEqual({ status: 'skip', reason: 'not_direct_owner' });
      expect(await readRequests(remoteConnectionId)).toEqual([expect.objectContaining({ amount_remaining: 45_000 })]);
    });
  });
});
