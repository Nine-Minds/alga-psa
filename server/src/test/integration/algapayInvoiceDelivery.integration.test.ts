import { randomUUID } from 'node:crypto';
import { createElement } from 'react';
import { NextRequest } from 'next/server';
import Stripe from 'stripe';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { EmulatorHost } from '@alga-psa/emulator-host';
import algapay from '@alga-psa/emulator-algapay';
import {
  AlgaPayClient,
  type AlgaPayRetryConfig,
  type DeliveryRecord,
  type PaymentRequest,
} from '@alga-psa/shared/lib/algapay';
import { featureFlags } from '@alga-psa/core/server';
import { destroyAdminConnection, destroyTenantConnection, runWithTenant, type AlgapayPreferencesJson } from '@alga-psa/db';
import { getJobProgressAction } from '@alga-psa/jobs/actions/job-actions/getJobProgressAction';
import JobStepHistory from '@alga-psa/jobs/components/monitoring/JobStepHistory';
import type { PaymentDetails } from '@alga-psa/types';

const testRuntime = vi.hoisted(() => ({
  tenant: '',
  userId: '',
  db: null as Knex | null,
  afterInvoiceRead: undefined as (() => Promise<void>) | undefined,
  failDelegationLookup: false,
  failCollectionOwnershipLookup: false,
  directCheckout: vi.fn(async () => ({ url: 'https://checkout.example.test/session' })),
  directProviderConfigured: false,
  sentEmails: [] as Array<Record<string, any>>,
  sendEmailBehavior: vi.fn(async (_params: any): Promise<{
    success: boolean; queued: boolean; providerMessageId?: string; error?: string;
  }> => ({
    success: true,
    queued: false,
    providerMessageId: `re_msg_${Math.random().toString(36).slice(2, 10)}`,
  })),
  pdfGeneratedFor: [] as string[],
  useRealJobService: false,
  recipientLocaleByEmail: new Map<string, string>(),
}));

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    tenantDb: (...args: Parameters<typeof actual.tenantDb>) => {
      const scoped = actual.tenantDb(...args);
      return {
        ...scoped,
        table: ((name: string) => {
          const query = scoped.table(name);
          if (name === 'algapay_invoice_delegations as d' && testRuntime.failCollectionOwnershipLookup) {
            query.first = (() => { throw new Error('Synthetic collection ownership query failure'); }) as typeof query.first;
          }
          return query;
        }) as typeof scoped.table,
      };
    },
    algapayTables: (...args: Parameters<typeof actual.algapayTables>) => {
      const tables = actual.algapayTables(...args);
      return {
        ...tables,
        invoiceDelegations: () => {
          const query = tables.invoiceDelegations();
          const first = query.first.bind(query);
          query.first = ((...columns: string[]) => {
            if (testRuntime.failDelegationLookup ||
                (testRuntime.failCollectionOwnershipLookup && columns[0] === 'delegation_id')) {
              throw new Error('Synthetic delegation query failure');
            }
            return first(...columns);
          }) as typeof query.first;
          return query;
        },
      };
    },
  };
});

vi.mock('@alga-psa/billing/lib/payments/paymentServiceInternal', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/billing/lib/payments/paymentServiceInternal')>();
  return {
    ...actual,
    getPaymentService: async (tenant: string) => testRuntime.directProviderConfigured ? {
      hasEnabledProvider: async () => true,
      getPaymentSettings: async () => ({ paymentLinkExpirationHours: 72, paymentLinksInEmails: true }),
      getOrCreatePaymentLink: testRuntime.directCheckout,
    } : actual.getPaymentService(tenant),
  };
});

const stripe = vi.hoisted(() => ({
  lookup: vi.fn<(id: string) => Promise<PaymentDetails | null>>(),
  verifiedUnused: vi.fn<(id: string) => Promise<PaymentDetails | null>>(),
  expire: vi.fn(),
  reconcileReservation: vi.fn(),
  prepareCheckout: vi.fn(),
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
      getPaymentLinkStatus: stripe.lookup,
      getVerifiedUnusedCheckout: stripe.verifiedUnused,
      expirePaymentLink: stripe.expire,
      submitReservedCheckout: stripe.reconcileReservation,
      prepareCheckoutSession: stripe.prepareCheckout,
    }),
  };
});

vi.mock('@alga-psa/db/admin', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/db/admin')>(),
  // The webhook route discovers tenants through the admin connection.
  getAdminConnection: async () => testRuntime.db,
}));

vi.mock('@alga-psa/event-bus/publishers', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/event-bus/publishers')>(),
  publishWorkflowEvent: vi.fn(async () => undefined),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: (...args: any[]) => unknown) => (...args: any[]) =>
    action({ user_id: testRuntime.userId }, { tenant: testRuntime.tenant }, ...args),
  runWithApiKeyUser: (_user: unknown, fn: () => unknown) => fn(),
  getSession: vi.fn(async () => null),
  AuthenticationError: class AuthenticationError extends Error {},
}));

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: vi.fn(async () => true),
}));

vi.mock('@alga-psa/email', () => ({
  StaticTemplateProcessor: class {
    constructor(public subject: string, public html: string, public text: string) {}
  },
  TenantEmailService: {
    getInstance: vi.fn(() => ({
      sendEmail: async (params: any) => {
        testRuntime.sentEmails.push(params);
        return testRuntime.sendEmailBehavior(params);
      },
    })),
  },
}));

vi.mock('@alga-psa/storage/StorageService', () => ({
  StorageService: {
    downloadFile: vi.fn(async () => ({ buffer: Buffer.from('%PDF-1.4 synthetic-t003') })),
  },
}));

vi.mock('@alga-psa/notifications/notifications/emailLocaleResolver', () => ({
  resolveEmailLocale: vi.fn(async (_tenant: string, ctx: { email?: string }) => {
    const email = (ctx?.email ?? '').toLowerCase();
    return testRuntime.recipientLocaleByEmail.get(email) ?? 'en';
  }),
  getTenantDefaultLocale: vi.fn(async () => 'en'),
}));

vi.mock('server/src/services/job.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('server/src/services/job.service')>();
  return {
    JobService: {
      create: vi.fn(async () => testRuntime.useRealJobService
        ? new actual.JobService({} as never)
        : {
            getJobDetails: vi.fn(async () => []),
            createJobDetail: vi.fn(async () => randomUUID()),
            updateJobDetailRecord: vi.fn(async () => undefined),
            updateJobStatus: vi.fn(async () => undefined),
          }),
    },
  };
});

vi.mock('@alga-psa/billing/services/pdfGenerationService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/billing/services/pdfGenerationService')>();
  return {
    ...actual,
    createPDFGenerationService: (tenant: string) => ({
      generateAndStore: async ({ invoiceId, invoiceNumber, userId }: any) => {
        testRuntime.pdfGeneratedFor.push(invoiceId);
        const db = testRuntime.db!;
        const existingAssoc = await db('document_associations')
          .where({ tenant, entity_id: invoiceId, entity_type: 'invoice' })
          .first();
        if (existingAssoc) {
          return { file_id: randomUUID(), document_id: existingAssoc.document_id };
        }
        const docId = randomUUID();
        const actorUserId =
          userId && userId !== 'system' ? userId : testRuntime.userId;
        await db('documents').insert({
          tenant,
          document_id: docId,
          document_name: `Invoice_${invoiceNumber}.pdf`,
          user_id: actorUserId,
          created_by: actorUserId,
          is_client_visible: false,
        });
        await db('document_associations').insert({
          tenant,
          association_id: randomUUID(),
          document_id: docId,
          entity_id: invoiceId,
          entity_type: 'invoice',
        });
        return { file_id: randomUUID(), document_id: docId };
      },
    }),
  };
});

vi.mock('@alga-psa/billing/actions/invoiceQueries', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/billing/actions/invoiceQueries')>();
  return {
    ...actual,
    getInvoiceForRendering: async (invoiceId: string) => {
      const db = testRuntime.db!;
      const row = await db('invoices')
        .where({ tenant: testRuntime.tenant, invoice_id: invoiceId })
        .first();
      if (!row) return null;
      const afterRead = testRuntime.afterInvoiceRead;
      testRuntime.afterInvoiceRead = undefined;
      await afterRead?.();
      return {
        ...row,
        currencyCode: row.currency_code || 'USD',
      };
    },
  };
});

import { resolvePayLink } from '@alga-psa/billing/actions/payLinkResolver';
import { issuePaymentLinkToken } from '@alga-psa/billing/lib/payments/paymentLinkToken';
import {
  getInvoicePaymentLinkAction,
  retryAlgaPayInvoicePaymentLinkAction,
} from '@alga-psa/billing/actions/invoicePaymentLinkActions';
import { recordExternalPayment, reverseExternalPayment } from '@alga-psa/billing/services/accountingSync/recordExternalPayment';
import { applyCreditToInvoiceInternal } from '@alga-psa/billing/actions/creditActions';
import { publishGeneratedDocumentsToClientWithDb } from '@alga-psa/billing/services';
import {
  ALGAPAY_FEATURE_FLAG,
  AlgaPayConnectionService,
  AlgaPayPublishGate,
  AlgaPaySyncEngine,
  createAlgaPayExternalReferenceResolver,
  createAlgaPaySyncHandlerRegistry,
  createKnexAlgaPayConnectionStore,
  createKnexAlgaPaySyncStore,
  recoverAlgaPayInvoiceCredit,
  registerAlgaPayDeliveryHandlers,
  registerAlgaPayPublishHandlers,
  registerAlgaPayDelegationMutationHandlers,
  reportLocalInvoiceDeliveryStatus,
  setAlgaPayDeliveryRuntimeOverride,
  type AlgaPaySecretStore,
  type AlgaPayServerConfig,
} from '@alga-psa/billing/services/algapay';
import { resolveInvoiceCollectionOwner } from '@alga-psa/billing/services/invoiceCollectionOwner';
import { finalizeInvoiceWithKnex } from '@alga-psa/billing/actions/invoiceModification';
import { getInvoiceEmailLinkContext } from '@alga-psa/billing/actions/invoiceEmailLinkContext';
import { getAlgaPayPortalInvoiceContexts } from '@alga-psa/billing/services/algapay/payerAutopayService';
import { getInvoicePaymentLinkAction } from '@alga-psa/billing/actions/invoicePaymentLinkActions';
import { sendInvoiceEmailAction } from '@alga-psa/billing/actions/invoiceJobActions';
import { InvoiceEmailHandler, type InvoiceEmailJobData } from 'server/src/lib/jobs/handlers/invoiceEmailHandler';
import { interruptStripeCheckoutRead, loseStripeCheckoutReadOwner } from '../../../test-utils/interruptStripeCheckoutRead';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { describeWithDb } from '../../../test-utils/requireDb';
import { readAlgaPayPollHandle } from '../../../test-utils/algapay';
import { createClient, createTenant, createUser } from '../../../test-utils/testDataFactory';
import { getSecret } from '../../lib/utils/getSecret';

/**
 * Migrated PostgreSQL + S1 AlgaPay sandbox simulator integration tests for Slice S8
 * (plan pl-9b55ce36, feature F008, test T003).
 *
 * Run: npx vitest run --root server src/test/integration/algapayInvoiceDelivery.integration.test.ts
 */

wireLocalTestDbEnv();
const describeDb = await describeWithDb();
const databaseName = `algapay_s8_t003_${randomUUID().replaceAll('-', '')}`;
let db: Knex;
let host: EmulatorHost;
let controlUrl: string;
let apiBaseUrl: string;

const CONFIG: AlgaPayServerConfig = {
  environment: 'sandbox',
  installationId: 's8-t003-delivery-appliance',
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

async function seedTenantUser(tenant: string): Promise<string> {
  return createUser(db, tenant, {
    first_name: 'Billing',
    last_name: 'Admin',
    user_type: 'internal',
  });
}

async function seedLocalSmtpSender(tenant: string): Promise<void> {
  await db('tenant_email_settings').insert({
    tenant,
    default_from_domain: 'billing.msp.example',
    email_provider: 'smtp',
    provider_configs: JSON.stringify([
      {
        providerId: 'smtp-local-1',
        providerType: 'smtp',
        isEnabled: true,
        config: { host: 'smtp.msp.example', port: 587, from: 'billing@billing.msp.example' },
      },
    ]),
  });
}

async function seedDraftInvoice(
  tenant: string,
  opts: {
    clientId?: string;
    billingEmail?: string;
    totalAmount?: number;
    currencyCode?: string;
    algapayPreferences?: AlgapayPreferencesJson | null;
    invoiceNumber?: string;
  } = {},
): Promise<{ invoiceId: string; clientId: string; invoiceNumber: string }> {
  const clientId =
    opts.clientId ?? (await createClient(db, tenant, `T003 Client ${randomUUID().slice(0, 6)}`));
  if (opts.billingEmail) {
    await db('clients')
      .where({ tenant, client_id: clientId })
      .update({ billing_email: opts.billingEmail });
  }
  const invoiceId = randomUUID();
  const invoiceNumber = opts.invoiceNumber ?? `INV-${invoiceId.slice(0, 8).toUpperCase()}`;
  const totalAmount = opts.totalAmount ?? 24500;

  await db('invoices').insert({
    tenant,
    invoice_id: invoiceId,
    invoice_number: invoiceNumber,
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
    billing_profile_id: null,
    currency_code: opts.currencyCode ?? 'USD',
    tax_source: 'internal',
    payment_method: null,
    algapay_preferences: opts.algapayPreferences ? JSON.stringify(opts.algapayPreferences) : null,
  });

  return { invoiceId, clientId, invoiceNumber };
}

function buildJobData(tenant: string, userId: string, invoiceIds: string[], overrides: Partial<InvoiceEmailJobData> = {}): InvoiceEmailJobData {
  return {
    jobServiceId: randomUUID(),
    tenantId: tenant,
    invoiceIds,
    steps: invoiceIds.flatMap((invoiceId) => [
      { stepName: `PDF ${invoiceId}`, type: 'pdf_generation', metadata: { invoiceId, tenantId: tenant } },
      { stepName: `Email ${invoiceId}`, type: 'email_sending', metadata: { invoiceId, tenantId: tenant } },
    ]),
    metadata: { user_id: userId, tenantId: tenant },
    ...overrides,
  };
}

async function isInvoiceDocumentClientVisible(tenant: string, invoiceId: string): Promise<boolean> {
  const row = await db('document_associations as da')
    .join('documents as d', function () {
      this.on('d.tenant', '=', 'da.tenant').andOn('d.document_id', '=', 'da.document_id');
    })
    .where({ 'da.tenant': tenant, 'da.entity_id': invoiceId, 'da.entity_type': 'invoice' })
    .first('d.is_client_visible');
  return Boolean(row?.is_client_visible);
}

describeDb('AlgaPay Slice S8 / T003 — invoice delivery routing, ownership, ambiguous-timeout recovery, and bidirectional status (migrated PostgreSQL + S1 simulator)', () => {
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

  function makePublishGate() {
    return new AlgaPayPublishGate({
      store: createKnexAlgaPayConnectionStore(db, () => host.clock.now()),
      secrets: secrets.store,
      config: CONFIG,
      clock: () => host.clock.now(),
      clientFactory: makeClientFactory(),
    });
  }

  function makeEngine() {
    const registry = createAlgaPaySyncHandlerRegistry();
    registerAlgaPayPublishHandlers(registry);
    registerAlgaPayDelegationMutationHandlers(registry);
    registerAlgaPayDeliveryHandlers(registry, {
      externalReferenceResolver: createAlgaPayExternalReferenceResolver(CONFIG),
    });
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
    enabledCapabilities?: Partial<{
      ach_debit: boolean;
      card: boolean;
      delegated_delivery: boolean;
      pdf_transfer: boolean;
    }>,
  ): Promise<{ connectionId: string; remoteConnectionId: string }> {
    const started = await connService.start(tenant);
    const connId = started.view.connectionId;
    const handle = await readAlgaPayPollHandle(secrets.store, tenant, connId);
    await control('algapay/actions/approve-onboarding', {
      pollHandle: handle,
      merchant: { supported_currencies: ['USD', 'EUR'] },
      ...(enabledCapabilities ? { enabledCapabilities } : {}),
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

  async function seedCreditEligibleCharge(tenant: string, invoiceId: string, amount: number) {
    await db('invoice_charges').insert({
      tenant, invoice_id: invoiceId,
      description: 'Synthetic service', quantity: 1, unit_price: amount,
      total_price: amount, net_amount: amount, tax_rate: 0, is_manual: true,
    });
  }

  async function seedCredit(tenant: string, clientId: string, amount: number) {
    const transactionId = randomUUID();
    await db('transactions').insert({
      tenant, transaction_id: transactionId, client_id: clientId,
      amount, type: 'credit_issuance', status: 'completed', currency_code: 'USD',
    });
    await db('credit_tracking').insert({
      tenant, credit_id: randomUUID(), client_id: clientId,
      transaction_id: transactionId, amount, remaining_amount: amount,
      currency_code: 'USD', is_expired: false,
    });
  }

  async function finalizeAndPublish(tenant: string, connectionId: string, invoiceId: string, skipAutoApply = false) {
    await finalizeInvoiceWithKnex(invoiceId, db, tenant, null, { internalValidation: true, skipAutoApply });
    const engine = makeEngine();
    const summary = await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });
    expect(summary.succeeded).toBeGreaterThanOrEqual(1);
    const del = await db('algapay_invoice_delegations')
      .where({ tenant, invoice_id: invoiceId })
      .first();
    expect(del?.remote_request_id).toBeTruthy();
    return del;
  }

  beforeAll(async () => {
    db = await createTestDbConnection({ databaseName, runSeeds: false });
    testRuntime.db = db;
    host = new EmulatorHost({
      emulators: [algapay],
      controlPort: 0,
      ports: { algapay: 0 },
      seed: 803,
    });
    const started = await host.start();
    controlUrl = `http://127.0.0.1:${started.controlPort}`;
    apiBaseUrl = `http://127.0.0.1:${started.ports.algapay}/v1`;

    setEnv('EDITION', 'community');
    setEnv('NEXT_PUBLIC_EDITION', 'community');
    setEnv('NEXTAUTH_URL', 'https://portal.msp.example');
    setEnv('NEXTAUTH_SECRET', 'synthetic-s12-payment-link-test-secret');
    setEnv('ALGAPAY_ENVIRONMENT', CONFIG.environment);
    setEnv('ALGAPAY_INSTALLATION_ID', CONFIG.installationId);
    setEnv('ALGAPAY_BASE_URL', apiBaseUrl);
    setEnv('DB_NAME_SERVER', databaseName);
    await destroyTenantConnection();

    syncStore = createKnexAlgaPaySyncStore(db, () => host.clock.now(), {
      publishInvoiceDocuments: (trx, t, invoiceId) =>
        publishGeneratedDocumentsToClientWithDb(trx, t, 'invoice', invoiceId),
    });
    connService = new AlgaPayConnectionService({
      store: createKnexAlgaPayConnectionStore(db, () => host.clock.now()),
      secrets: secrets.store,
      config: CONFIG,
      clock: () => host.clock.now(),
      clientFactory: makeClientFactory(),
    });
  }, 180_000);

  beforeEach(async () => {
    stripe.verifiedUnused.mockReset().mockResolvedValue(null);
    host.clock.resetOffset();
    stripe.expire.mockReset();
    stripe.prepareCheckout.mockReset();
    featureFlags.clearCache();
    featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, true);
    testRuntime.sentEmails = [];
    testRuntime.failCollectionOwnershipLookup = false;
    testRuntime.directProviderConfigured = false;
    testRuntime.directCheckout.mockClear();
    testRuntime.pdfGeneratedFor = [];
    testRuntime.useRealJobService = false;
    testRuntime.recipientLocaleByEmail.clear();
    testRuntime.sendEmailBehavior.mockReset();
    testRuntime.sendEmailBehavior.mockImplementation(async () => ({
      success: true,
      queued: false,
      providerMessageId: `re_msg_${randomUUID().slice(0, 8)}`,
    }));
    setAlgaPayDeliveryRuntimeOverride({
      config: CONFIG,
      publishGate: makePublishGate(),
      clock: () => host.clock.now(),
    });
    await control('algapay/faults/lost-response/disarm').catch(() => undefined);
    await control('algapay/faults/operation-fault/disarm').catch(() => undefined);
    await control('algapay/faults/event-anomaly/disarm').catch(() => undefined);
  });

  afterAll(async () => {
    setAlgaPayDeliveryRuntimeOverride(null);
    featureFlags.clearOverride(ALGAPAY_FEATURE_FLAG);
    featureFlags.clearCache();
    await destroyAdminConnection();
    await destroyTenantConnection().catch(() => undefined);
    if (host) await host.stop().catch(() => undefined);
    if (db) await db.destroy().catch(() => undefined);
    restoreEnv();

    const adminPassword =
      process.env.DB_PASSWORD_ADMIN ||
      (await getSecret('postgres_password', 'DB_PASSWORD_ADMIN', 'postpass123'));
    const { default: knexFactory } = await import('knex');
    const admin = knexFactory({
      client: 'pg',
      connection: {
        host: process.env.DB_HOST || '127.0.0.1',
        port: Number(process.env.DB_PORT || 5432),
        user: process.env.DB_USER_ADMIN || 'postgres',
        password: adminPassword,
        database: 'postgres',
      },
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
  }, 60_000);

  it.each([
    'deliver', 'bank pending', 'delivery failure', 'legacy unpaid', 'legacy partial payment', 'legacy full payment',
    'legacy live Checkout read', 'active live Checkout read',
    'legacy live Checkout read with conflicting completion', 'active live Checkout read with conflicting completion',
    'active completed unpaid Checkout', 'active completed unpaid Checkout then paid',
    'active completed unpaid Checkout with receipt fallback',
    'active completed unpaid Checkout with receipt fallback then paid',
    'legacy completed unpaid Checkout with receipt fallback',
    'legacy completed unpaid Checkout with receipt fallback then paid',
    'interrupted completed paid Checkout then paid',
    'interrupted active paid Checkout with receipt-only intent then paid',
    'interrupted active paid Checkout with receipt-only intent and with live owner then paid',
    'interrupted active paid Checkout with receipt-only intent and with conflicting history then paid',
    'interrupted active paid Checkout with unrelated direct charge then paid',
    'interrupted active paid Checkout with unrelated direct charge before attempt update then paid',
    'interrupted active paid Checkout with unidentified charge then paid',
    'interrupted active paid Checkout with receipt-only intent and with conflicting history on first page then paid',
    'interrupted active paid Checkout with receipt-only evidence mutated during history then paid',
    'interrupted active paid Checkout with receipt-only evidence moved during history then paid',
    ...['active', 'expire_pending', 'cancelled'].flatMap((status) => [
      `interrupted ${status} paid Checkout then paid`,
      `interrupted ${status} paid Checkout after direct handoff then paid`,
      `interrupted ${status} paid Checkout twice then paid`,
      `interrupted ${status} paid Checkout before provider then paid`,
      `interrupted ${status} paid Checkout with live owner then paid`,
      `interrupted ${status} paid Checkout with conflicting history then paid`,
    ]),
    'legacy abandoned read', 'active abandoned read',
    'legacy abandoned read with pending completion', 'active abandoned read with pending completion',
    'interrupted provider expiration then canceled', 'interrupted provider expiration then paid',
    'interrupted provider expiration then fully paid', 'provider expiration interrupted before I/O',
    'active delivery hold then paid', 'active delivery hold then fully paid',
    'legacy status first then canceled', 'legacy status first then paid', 'legacy status first then fully paid',
    'legacy interrupted webhook lookup then canceled', 'legacy interrupted webhook lookup then paid',
    'legacy interrupted webhook lookup then fully paid',
    'creation interrupted lookup then canceled', 'creation interrupted lookup then paid',
    'creation interrupted lookup then fully paid',
    'creation failed receipt promotion then paid', 'creation failed receipt promotion then fully paid',
    'creation failed nested receipt insert then canceled', 'creation failed nested receipt insert then paid',
    'creation failed nested receipt insert then fully paid', 'creation failed nested receipt insert and parent promotion then paid',
    'signed unpaid expiration lookup then canceled', 'signed unpaid expiration lookup then paid',
    'signed unpaid expiration lookup then fully paid', 'signed expiration interrupted before provider lookup',
    'signed expiration interrupted at legacy receipt ownership', 'signed expiration interrupted at tenant receipt ownership',
    'signed expiration interrupted at legacy marker acknowledgement', 'signed expiration interrupted at tenant marker acknowledgement',
    'signed expiration interrupted at legacy owner loss', 'signed expiration interrupted at tenant owner loss',
    'signed expiration interrupted at legacy owner loss with later payment',
    'signed expiration interrupted at tenant owner loss with later payment',
    'signed expiration interrupted at legacy second lookup then canceled',
    'signed expiration interrupted at tenant second lookup then paid',
    'signed expiration interrupted at tenant second lookup then fully paid',
    'signed expiration interrupted at legacy exact cancellation in history',
    'signed expiration interrupted at tenant exact cancellation in history',
    'signed expiration interrupted at legacy cancellation in history with a same-page conflict',
    'signed expiration interrupted at tenant cancellation in history with a same-page conflict',
    'signed expiration interrupted at legacy cancellation in history with a subsequent-page conflict',
    'signed expiration interrupted at tenant cancellation in history with a subsequent-page conflict',
    'creation interrupted after reserving the lookup before Stripe',
  ])(
    'T022 clears the original email hold after credit recovery (%s)', async (scenario) => {
    const tenant = await createTenant(db, 'T022 Local Reminder');
    const userId = await seedTenantUser(tenant);
    testRuntime.tenant = tenant;
    testRuntime.userId = userId;
    await seedLocalSmtpSender(tenant);
    const { connectionId, remoteConnectionId } = await connectTenant(tenant, { card: true });
    const legacy = scenario.startsWith('legacy');
    const legacyStatus = scenario.startsWith('legacy status first');
    const legacyLookup = scenario.startsWith('legacy interrupted webhook lookup');
    const creationPromotion = scenario.startsWith('creation failed receipt promotion');
    const nestedInsertFailure = scenario.startsWith('creation failed nested receipt insert');
    const parentPromotionFailure = nestedInsertFailure && scenario.includes('parent promotion');
    const creationPreContact = scenario.startsWith('creation interrupted after reserving');
    const creationLookup = creationPreContact || creationPromotion || nestedInsertFailure || scenario.startsWith('creation interrupted lookup');
    const interruptedSignedRead = scenario.startsWith('signed expiration interrupted');
    const secondLookupPayment = scenario.includes('second lookup');
    const cancellationInHistory = scenario.includes('cancellation in history');
    const signedLookup = scenario.startsWith('signed unpaid expiration lookup');
    const signedExpiration = signedLookup || interruptedSignedRead;
    const liveRead = scenario.includes('live Checkout read');
    const conflictingCompletion = scenario.endsWith('conflicting completion');
    const completedUnpaid = scenario.includes('completed unpaid Checkout');
    const interruptedPaidRead = /^interrupted (completed|active|expire_pending|cancelled) paid Checkout/.test(scenario);
    const afterDirectHandoff = scenario.includes('after direct handoff');
    const twoPayments = scenario.includes('receipt-only intent and with conflicting history');
    const receiptFallback = scenario.includes('receipt fallback');
    const abandonedRead = scenario.includes('abandoned read');
    const pendingCompletion = scenario.endsWith('pending completion');
    const interruptedExpiration = scenario.startsWith('interrupted provider expiration');
    const beforeExpirationIO = scenario === 'provider expiration interrupted before I/O';
    const activeDeliveryHold = scenario.startsWith('active delivery hold');
    const paid = scenario.endsWith('fully paid') ? (activeDeliveryHold ? 45_000 : 50_000)
      : scenario === 'legacy full payment' ? 50_000
      : scenario === 'legacy partial payment' || (legacy && pendingCompletion) || scenario.endsWith('then paid') ? 15_000 : 0;
    const { invoiceId, clientId, invoiceNumber } = await seedDraftInvoice(tenant, {
      billingEmail: 'credit-reminder@example.test',
      totalAmount: 50_000,
    });
    await db('invoice_charges').insert({
      tenant, invoice_id: invoiceId, description: 'Managed services', quantity: 1,
      unit_price: 50_000, total_price: 50_000, net_amount: 50_000, tax_rate: 0, is_manual: true,
    });
    const transactionId = randomUUID();
    await db('transactions').insert({
      tenant, transaction_id: transactionId, client_id: clientId, amount: 5_000,
      type: 'credit_issuance', status: 'completed', description: 'Synthetic account credit', currency_code: 'USD',
    });
    await db('credit_tracking').insert({
      tenant, credit_id: randomUUID(), client_id: clientId, transaction_id: transactionId,
      amount: 5_000, remaining_amount: 5_000, currency_code: 'USD', is_expired: false,
    });

    await db.transaction((trx) => finalizeInvoiceWithKnex(invoiceId, trx, tenant, null));
    expect(await db('algapay_command_outbox').where({ tenant }).first()).toMatchObject({
      status: 'held_for_credit',
    });
    const held = await sendInvoiceEmailAction([invoiceId], undefined, undefined, { deliveryMode: 'local' });
    expect(held).toMatchObject({
      results: [{ success: false, reason: 'algapay-credit-resolution-pending' }],
    });
    // Nonpayment delivery still renders an amount in the existing templates.
    const nonpayment = await sendInvoiceEmailAction([invoiceId], undefined, undefined, { deliveryMode: 'nonpayment' });
    expect(nonpayment).toMatchObject({
      results: [{ success: false, reason: 'algapay-credit-resolution-pending' }],
    });
    featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
    try {
      expect(await sendInvoiceEmailAction([invoiceId])).toMatchObject({
        results: [{ success: false, reason: 'algapay-credit-resolution-pending' }],
      });
    } finally {
      featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, true);
    }
    expect(testRuntime.sentEmails).toHaveLength(0);
    expect(testRuntime.pdfGeneratedFor).toHaveLength(0);
    expect(await db('algapay_delivery_records').where({ tenant })).toHaveLength(0);

    // Deliver the unrelated invoice before the job encounters the credit hold.
    const unrelated = await seedDraftInvoice(tenant, {
      billingEmail: 'unrelated@example.test',
      algapayPreferences: { enabled: false },
    });
    await finalizeInvoiceWithKnex(unrelated.invoiceId, db, tenant, null);
    const job = buildJobData(tenant, userId, [unrelated.invoiceId, invoiceId], {
      deliveryMode: 'local', isResend: true,
    });
    await db('jobs').insert({
      tenant, job_id: job.jobServiceId, user_id: userId, type: 'invoice_email', status: 'processing',
    });
    testRuntime.useRealJobService = true;
    await expect(InvoiceEmailHandler.handle('pg-t022-batch', job)).rejects
      .toThrow(`Delivery for Invoice #${invoiceNumber} is delayed. Automatic credit is still being resolved`);
    expect(testRuntime.sentEmails.map((email) => email.entityId)).toEqual([unrelated.invoiceId]);
    expect(testRuntime.pdfGeneratedFor).toEqual([unrelated.invoiceId]);
    const delayedDetail = () => db('job_details').where({
      tenant, job_id: job.jobServiceId, step_name: `Email ${invoiceId}`,
    });
    const delay = await delayedDetail().first();
    expect(delay).toMatchObject({
      status: 'pending',
      metadata: {
        invoiceId, invoiceNumber, deliveryDelayReason: 'algapay-credit-resolution-pending',
        details: expect.stringContaining(`Delivery for Invoice #${invoiceNumber} is delayed. Automatic credit`),
      },
    });
    const getMonitoredHistory = async () => {
      const progress = await getJobProgressAction(job.jobServiceId);
      if (!('details' in progress)) throw new Error('Expected job progress for the invoice email batch');
      return {
        steps: progress.details,
        html: renderToStaticMarkup(createElement(JobStepHistory, { steps: progress.details })),
      };
    };
    const delayText = `Delivery for Invoice #${invoiceNumber} is delayed. Automatic credit is still being resolved`;
    const heldHistory = await getMonitoredHistory();
    expect(heldHistory.html).toContain(delayText);
    expect(heldHistory.steps.find((step) => step.id === delay.detail_id)?.metadata).toEqual({
      deliveryDelayMessage: expect.stringContaining(delayText),
      deliveryDelayReason: 'algapay-credit-resolution-pending',
    });
    testRuntime.tenant = await createTenant(db, 'T022 Other Job Monitor Tenant');
    try {
      expect(await getJobProgressAction(job.jobServiceId)).not.toHaveProperty('details');
    } finally {
      testRuntime.tenant = tenant;
    }

    expect(await db('job_details').where({
      tenant, job_id: job.jobServiceId, step_name: `Email ${unrelated.invoiceId}`, status: 'completed',
    }).first()).toBeDefined();
    expect(await db('jobs').where({ tenant, job_id: job.jobServiceId }).first()).toMatchObject({
      metadata: { initialCreditDeliveryHold: true },
    });
    featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
    await expect(InvoiceEmailHandler.handle('pg-t022-batch', job)).rejects
      .toThrow(`Delivery for Invoice #${invoiceNumber} is delayed. Automatic credit is still being resolved`);
    expect(testRuntime.sentEmails.map((email) => email.entityId)).toEqual([unrelated.invoiceId]);

    expect(await delayedDetail()).toEqual([expect.objectContaining({
      detail_id: delay.detail_id, status: 'pending', metadata: delay.metadata,
    })]);
    expect((await getMonitoredHistory()).html).toContain(delayText);

    if (legacy || abandonedRead || liveRead || completedUnpaid || interruptedPaidRead || interruptedExpiration || beforeExpirationIO || activeDeliveryHold || creationLookup || signedExpiration) {
      vi.stubEnv('EDITION', 'enterprise');
      try {
        const migration = await import('../../../../ee/server/migrations/20251124120000_create_payment_provider_tables.cjs');
        const recoveryMigration = await import('../../../../ee/server/migrations/20261222150000_track_legacy_checkout_credit_recovery.cjs');
        await migration.up(db);
        await recoveryMigration.up(db);
        const { PaymentService } = await import('../../../../ee/server/src/lib/payments/PaymentService');
        await db('payment_provider_configs').insert({ tenant, provider_type: 'stripe', is_enabled: true });
        const sessionId = `cs_${randomUUID()}`;
        const intentId = `pi_${randomUUID()}`;
        const linkId = randomUUID();
        const link = () => db('invoice_payment_links').where({ tenant, link_id: linkId }).first();
        const delegation = () => db('algapay_invoice_delegations').where({ tenant, invoice_id: invoiceId });
        // Enterprise payments expects the auto-pay tables and their bank-debit columns, as on any migrated database.
        const autopayMigration = await import('../../../../ee/server/migrations/20260926091000_create_autopay_tables.cjs');
        await autopayMigration.up(db);
        await (await import('../../../../ee/server/migrations/20261228031312_stripe_ach_autopay.cjs')).up(db);
        await (await import('../../../../ee/server/migrations/20261228035400_recover_stripe_ach_work.cjs')).up(db);
        const seedDirectCard = async (client: string, customer: string) => {
          const [profile] = await db('client_billing_profiles').where({ tenant, client_id: client, is_default: true });
          const profileId = profile?.billing_profile_id ?? randomUUID();
          if (!profile) await db('client_billing_profiles').insert({
            tenant, billing_profile_id: profileId, client_id: client, name: 'Primary', is_default: true,
          });
          const methodId = randomUUID();
          await db('payment_methods').insert({
            tenant, client_id: client, billing_profile_id: profileId, payment_method_id: methodId,
            type: 'credit_card', provider_type: 'stripe', status: 'active', last4: '4242',
            external_customer_id: customer, external_payment_method_id: `pm_${methodId}`,
          });
          return { profileId, methodId };
        };
        if (afterDirectHandoff) {
          const { profileId, methodId } = await seedDirectCard(clientId, 'cus_t022_completed_delivery');
          await db('billing_profile_autopay').insert({
            tenant, billing_profile_id: profileId, client_id: clientId, is_enabled: true,
            payment_method_id: methodId, authorized_at: new Date(), authorization_source: 'client_portal',
            consent_text_version: '1',
          });
          await recoverAlgaPayInvoiceCredit(db, tenant, host.clock.now());
          expect((await delegation().first()).coordination_state).toMatchObject({
            initial_credit_released_to_direct: true,
            initial_credit_direct_enrollment: { billing_profile_id: profileId, payment_method_id: methodId },
          });
        } else if (activeDeliveryHold) {
          // Seed the same durable direct-release state produced by a recovered direct mandate.
          await delegation().update({ state: 'withdrawn' });
          await recoverAlgaPayInvoiceCredit(db, tenant, host.clock.now());
          await delegation().update({
            coordination_state: { initial_credit_resolved: true, initial_credit_released_to_direct: true },
          });
        }
        await db('invoice_payment_links').insert({
          tenant, link_id: linkId, invoice_id: invoiceId, provider_type: 'stripe',
          external_link_id: sessionId, url: 'https://checkout.stripe.com/t022-delivery',
          status: legacy ? 'cancelled' : signedExpiration ? 'expire_pending' : 'active',
          amount: activeDeliveryHold ? 45_000 : abandonedRead || completedUnpaid || interruptedExpiration || legacyStatus || signedExpiration ? 50_000 : paid || 50_000, currency: 'USD',
          expires_at: activeDeliveryHold ? new Date(Date.now() + 3_600_000) : null,
          metadata: legacy ? { replaced: true } : signedExpiration ? { expire_state: 'awaiting_checkout_outcome' } : {},
        });
        const syncDue = async () => {
          host.clock.advance(60_001);
          await makeEngine().runTenantSync(tenant);
        };
        const requests = async () => (
          await stateView<Array<PaymentRequest & { connection_id: string }>>('payment-requests')
        ).filter((request) => request.connection_id === remoteConnectionId);
        const checkoutMetadata = { tenant_id: tenant, invoice_id: invoiceId, payment_link_id: linkId };
        const expectDelayed = async () => {
          await expect(InvoiceEmailHandler.handle('pg-t022-batch', job)).rejects.toThrow(delayText);
          expect(await delayedDetail()).toEqual([expect.objectContaining({
            detail_id: delay.detail_id, status: 'pending', metadata: delay.metadata,
          })]);
          expect(testRuntime.sentEmails.map((email) => email.entityId)).toEqual([unrelated.invoiceId]);
          expect(await requests()).toEqual([]);
          expect(await db('credit_allocations').where({ tenant, invoice_id: invoiceId })).toEqual([]);
        };
        vi.stubEnv('NEXT_PUBLIC_EDITION', 'enterprise');
        const secret = 'whsec_t022_delivery_' + tenant;
        vi.stubEnv(`TENANT_${tenant}_stripe_payment_webhook_secret`, secret);
        await db('payment_provider_configs').where({ tenant, provider_type: 'stripe' }).update({
            webhook_secret_vault_path: `tenant/${tenant}/stripe_payment_webhook_secret`,
        });
        const { POST } = await import('../../app/api/webhooks/stripe/payments/[tenantId]/route');
        const deliverCheckoutEvent = async (paymentLinkId: string, pendingIntent?: string) => {
          const body = JSON.stringify({
            id: `evt_${randomUUID()}`, object: 'event',
            type: pendingIntent ? 'checkout.session.completed' : 'checkout.session.expired',
            data: { object: {
              id: sessionId, status: pendingIntent ? 'complete' : 'expired',
              payment_status: 'unpaid', payment_intent: pendingIntent ?? null,
              amount_total: 50_000, currency: 'usd', metadata: { ...checkoutMetadata, payment_link_id: paymentLinkId },
            } },
          });
          const signature = Stripe.webhooks.generateTestHeaderString({ payload: body, secret });
          if (scenario.startsWith('signed expiration interrupted at legacy')) {
            const { POST: legacyPost } = await import('../../app/api/webhooks/stripe/payments/route');
            return legacyPost(new NextRequest('http://localhost/api/webhooks/stripe/payments', {
              method: 'POST', body, headers: { 'stripe-signature': signature },
            }));
          }
          return POST(new NextRequest(`http://localhost/api/webhooks/stripe/payments/${tenant}`, {
            method: 'POST', body,
            headers: { 'stripe-signature': signature },
          }), { params: Promise.resolve({ tenantId: tenant }) });
        };
        if (interruptedSignedRead) {
          featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, true);
          const service = await PaymentService.create(tenant);
          const { knex: receiptKnex } = service as unknown as { knex: Knex };
          const markerInterrupted = secondLookupPayment || cancellationInHistory || scenario.endsWith('marker acknowledgement');
          const ownerLost = scenario.includes('owner loss');
          stripe.lookup.mockReset();
          const deliver = () => deliverCheckoutEvent(linkId);
          const response = ownerLost
            ? await loseStripeCheckoutReadOwner(db, receiptKnex, deliver)
            : await interruptStripeCheckoutRead(receiptKnex, deliver, markerInterrupted ? 'marker acknowledgement'
              : scenario.endsWith('receipt ownership') ? 'ownership' : 'reservation');
          expect(response.status).toBe(503);
          expect(stripe.lookup).not.toHaveBeenCalled();
          expect(stripe.verifiedUnused).not.toHaveBeenCalled();
          const reads = db('payment_webhook_events').where({
            tenant, invoice_id: invoiceId, event_type: 'psa.checkout.credit_recovery_read',
          });
          const reservations = await reads.clone();
          expect(reservations).toMatchObject([{ processed: false, processing_status: 'processing' }]);
          if (markerInterrupted || ownerLost) {
            expect(reservations[0].event_data).not.toHaveProperty('checkout_expiration_before_provider');
          }
          await expectDelayed();

          if (!secondLookupPayment) featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
          const omitted: PaymentDetails = {
            paymentId: sessionId, amount: 50_000, status: 'cancelled', currency: 'USD', createdAt: host.clock.now(),
            checkout: { sessionId, status: 'expired', paymentStatus: 'unpaid', metadata: checkoutMetadata },
          };
          stripe.lookup.mockResolvedValue(omitted);
          const needsIndependentProof = markerInterrupted || ownerLost;
          if (needsIndependentProof) {
            const { StripePaymentProvider } = await import('../../../../ee/server/src/lib/payments/StripePaymentProvider');
            const adapter = new StripePaymentProvider(tenant);
            const expiresAt = Math.floor(host.clock.now().getTime() / 1000) - 86_400;
            const created = expiresAt - 86_400;
            const customer = 'cus_t022_delivery';
            const session = {
              id: sessionId, mode: 'payment', status: 'expired', payment_status: 'unpaid', payment_intent: null,
              amount_total: 50_000, currency: 'usd', customer: { id: customer }, created, expires_at: expiresAt, metadata: checkoutMetadata,
            };
            const retrieve = vi.fn().mockResolvedValue(session);
            const laterPayment = {
              id: 'pi_later_invoice', status: 'succeeded', customer, created: expiresAt + 3600,
              metadata: { tenant_id: tenant, invoice_id: unrelated.invoiceId },
            };
            const list = vi.fn(({ created: range }: { created: { lte?: number }; starting_after?: string }) => {
              const includeLater = scenario.endsWith('with later payment') &&
                (range.lte === undefined || range.lte >= laterPayment.created);
              return Promise.resolve({ data: includeLater ? [laterPayment] : [], has_more: false });
            }).mockResolvedValueOnce({
              data: [{ ...laterPayment, id: 'pi_possible', status: 'processing', created: expiresAt,
                metadata: { tenant_id: tenant, invoice_id: invoiceId } }],
              has_more: false,
            });
            const sessions = vi.fn().mockResolvedValue({ data: [], has_more: false });
            Object.assign(adapter, { stripe: { checkout: { sessions: { retrieve, list: sessions } }, paymentIntents: { list } } });
            stripe.verifiedUnused.mockImplementation(adapter.getVerifiedUnusedCheckout.bind(adapter));
            if (cancellationInHistory) {
              const intent = {
                id: intentId, status: 'canceled', amount: 50_000, currency: 'usd', created: expiresAt, customer,
              };
              list.mockReset().mockResolvedValue({ data: [intent], has_more: false });
              sessions.mockResolvedValue({
                data: [{ ...session, customer, status: 'open', payment_intent: intentId }], has_more: false,
              });
              await syncDue();
              await expectDelayed();

              if (scenario.endsWith(' conflict')) {
                const competing = { ...intent, id: 'pi_still_processing', status: 'processing' };
                const paginated = scenario.endsWith('subsequent-page conflict');
                list.mockImplementation(({ starting_after }) => starting_after
                  ? Promise.resolve({ data: [competing], has_more: false })
                  : Promise.resolve({ data: paginated ? [intent] : [intent, competing], has_more: paginated }));
                const associate = (intentIdForSession: string, sameSession: boolean) => ({
                  data: [{
                    ...session, customer, payment_intent: intentIdForSession,
                    id: sameSession ? sessionId : 'cs_other_invoice',
                    status: intentIdForSession === intentId ? 'expired' : 'complete',
                  }],
                  has_more: false,
                });
                sessions.mockClear().mockImplementation(({ payment_intent }) => associate(payment_intent, true));
                await syncDue();
                await expectDelayed();
                expect(await db('algapay_command_outbox').where({ tenant }).first())
                  .toMatchObject({ status: 'held_for_credit', payload: expect.not.objectContaining({ amount: expect.anything() }) });
                expect(await link()).toMatchObject({ status: 'expire_pending' });
                const observed = await reads.clone().where({ processed: true }).pluck('event_data');
                expect(observed.map((event) => event.data.object.payment_intent))
                  .toEqual(expect.arrayContaining([intentId, competing.id]));
                expect(sessions.mock.calls).toEqual([[{ payment_intent: intentId, limit: 1 }],
                  [{ payment_intent: competing.id, limit: 1 }]]);
                if (paginated) {
                  expect(list).toHaveBeenLastCalledWith({
                    customer, created: { gte: created, lte: expiresAt }, limit: 100, starting_after: intentId,
                  });
                }

                // Changing the association cannot erase an earlier observation.
                sessions.mockImplementation(({ payment_intent }) => associate(payment_intent, payment_intent === intentId));
                await syncDue();
                await expectDelayed();

                // Both exact intent identities can now be resolved from Stripe history.
                competing.status = 'canceled';
                sessions.mockImplementation(({ payment_intent }) => associate(payment_intent, true));
              } else {
                sessions.mockResolvedValue({
                  data: [{ ...session, customer, payment_intent: intentId }], has_more: false,
                });
              }
            } else if (secondLookupPayment) {
              const intent = {
                id: intentId, status: 'processing', amount: 50_000, currency: 'usd', created: expiresAt, customer,
              };
              stripe.lookup.mockImplementation(adapter.getPaymentLinkStatus.bind(adapter));
              retrieve.mockResolvedValueOnce(session)
                .mockResolvedValueOnce({ ...session, status: 'complete', payment_intent: intent });
              // Any subsequent independent lookup sees an exhaustive history with no payment.
              list.mockReset().mockResolvedValue({ data: [], has_more: false });
              await syncDue();
              await expectDelayed();
              expect(retrieve.mock.calls).toEqual([
                [sessionId, { expand: ['payment_intent'] }],
                [sessionId, { expand: ['payment_intent', 'customer'] }],
              ]);
              expect.soft(await reads.clone().where({ processed: true })).toMatchObject([{
                event_data: { data: { object: { id: sessionId, payment_intent: intentId, metadata: checkoutMetadata } } },
              }]);
              featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
              for (let pass = 0; pass < 2; pass++) {
                await syncDue();
                await expectDelayed();
                expect(await db('algapay_command_outbox').where({ tenant }).first())
                  .toMatchObject({ status: 'held_for_credit', payload: expect.not.objectContaining({ amount: expect.anything() }) });
                expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
                expect(await resolveInvoiceCollectionOwner({ tenantId: tenant, invoiceId, purpose: 'autopay', knex: db }))
                  .toMatchObject({ reason: 'credit-held' });
              }
              const cancellation: PaymentDetails = {
                ...omitted, paymentId: intentId, checkout: { ...omitted.checkout!, intentStatus: 'canceled' },
              };
              stripe.lookup.mockResolvedValue({ ...cancellation, paymentId: 'pi_unrelated' });
              const restarted = await PaymentService.create(tenant);
              expect(await restarted.processWebhookEvent({
                eventId: `evt_unrelated_${linkId}`, eventType: 'payment_intent.succeeded', provider: 'stripe',
                payload: {}, invoiceId: unrelated.invoiceId, paymentIntentId: 'pi_unrelated',
                amount: 1_000, currency: 'USD', status: 'succeeded',
              })).toMatchObject({ paymentRecorded: true });
              await syncDue();
              await expectDelayed();
              if (paid) {
                stripe.lookup.mockResolvedValue(omitted);
                const event = {
                  eventId: `evt_${intentId}`, eventType: 'payment_intent.succeeded', provider: 'stripe' as const,
                  payload: {}, invoiceId, paymentIntentId: intentId, amount: paid, currency: 'USD', status: 'succeeded' as const,
                };
                expect(await restarted.processWebhookEvent(event)).toMatchObject({ paymentRecorded: true });
                expect(await restarted.processWebhookEvent(event)).toMatchObject({ paymentRecorded: false });
              } else {
                stripe.lookup.mockResolvedValue(cancellation);
              }
            } else {
              await syncDue();
              await expectDelayed();
              expect(list).toHaveBeenCalledExactlyOnceWith({ customer, created: { gte: created, lte: expiresAt }, limit: 100 });
              expect(sessions).toHaveBeenCalledExactlyOnceWith({ payment_intent: 'pi_possible', limit: 1 });
            }
          }
          await syncDue();
          await syncDue();
          if (!secondLookupPayment && !cancellationInHistory) {
            expect(stripe.lookup.mock.calls).toEqual(needsIndependentProof ? [[sessionId], [sessionId]] : [[sessionId]]);
          }
          expect(await link()).toMatchObject({ status: paid ? 'completed' : 'expired', external_link_id: sessionId });
          expect(await reads.where({ processing_status: 'processing' })).toEqual([]);
          const allocations = await db('credit_allocations').where({ tenant, invoice_id: invoiceId });
          expect(allocations.map((entry) => Number(entry.amount))).toEqual(paid === 50_000 ? [] : [5_000]);
          if (secondLookupPayment) {
            const payments = await db('invoice_payments').where({ tenant, invoice_id: invoiceId });
            expect(payments.map((entry) => Number(entry.amount))).toEqual(paid ? [paid] : []);
            const credit = await db('credit_tracking').where({ tenant, transaction_id: transactionId }).first();
            expect(Number(credit.remaining_amount)).toBe(paid === 50_000 ? 5_000 : 0);
          }
        } else if (legacyStatus || legacyLookup || creationLookup || signedLookup) {
          featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, true);
          let service = await PaymentService.create(tenant);
          const omitted: PaymentDetails = {
            paymentId: sessionId, amount: 50_000, status: 'cancelled', currency: 'USD', createdAt: host.clock.now(),
            checkout: { sessionId, status: 'expired', paymentStatus: 'unpaid', metadata: checkoutMetadata },
          };
          const processing: PaymentDetails = {
            ...omitted, paymentId: intentId, status: 'processing',
            checkout: { ...omitted.checkout!, status: 'complete', intentStatus: 'processing' },
          };
          stripe.lookup.mockReset().mockResolvedValue(omitted);
          if (legacyStatus) {
            expect(await link()).toMatchObject({ status: 'cancelled', credit_recovery_checkout: null });
            stripe.lookup.mockImplementationOnce(async () => {
              expect.soft(await link()).toMatchObject({
                credit_recovery_checkout: { session_id: sessionId, payment_intent: null },
              });
              return processing;
            });
            const status = await service.getInvoicePaymentStatus(invoiceId);
            expect(status).toMatchObject({ paymentId: intentId, status: 'processing' });
            expect(status).not.toHaveProperty('checkout');
            expect(stripe.lookup).toHaveBeenCalledExactlyOnceWith(sessionId);
          } else {
            const request = {
              expires_at: 1, metadata: { ...checkoutMetadata, psa_checkout_reservation: linkId },
              ...(nestedInsertFailure ? { customer: 'cus_t022_insert_failure', mode: 'payment' } : {}),
            };
            const row = db('invoice_payment_links').where({ tenant, link_id: linkId });
            if (creationLookup) {
              await row.clone().update({
                status: 'creating', external_link_id: `creating:${linkId}`, amount: creationPromotion ? paid : 50_000,
                expires_at: new Date(0), metadata: { request },
              });
              const session = {
                id: sessionId, status: 'expired', payment_status: 'unpaid', payment_intent: null,
                amount_total: creationPromotion ? paid : 50_000, currency: 'usd',
                metadata: request.metadata,
              };
              stripe.reconcileReservation.mockReset().mockResolvedValue(creationPromotion ? null : session).mockResolvedValueOnce({
                ...session, status: 'complete', payment_intent: intentId,
                payment_status: creationPromotion ? 'paid' : 'unpaid',
              });
            } else {
              if (legacyLookup) await row.update({ credit_recovery_checkout: { session_id: sessionId, payment_intent: null } });
              stripe.lookup.mockResolvedValueOnce(processing);
            }
            if (creationPreContact) {
              const { knex: receiptKnex } = service as unknown as { knex: Knex };
              const lookup = () => service.recoverExpiredCheckoutCreations(invoiceId)
                .catch((error: Error) => error.message);
              expect(await interruptStripeCheckoutRead(receiptKnex, lookup, 'ownership')).toContain('interrupted Checkout read');
              expect(stripe.reconcileReservation).not.toHaveBeenCalled();
              const receipts = () => db('payment_webhook_events').where({
                tenant, invoice_id: invoiceId, event_type: 'psa.checkout.credit_recovery_read',
              });
              const [abandoned] = await receipts();
              expect(abandoned).toMatchObject({ processed: false, processing_status: 'processing' });
              await expectDelayed();

              featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
              service = await PaymentService.create(tenant);
              await service.recoverExpiredCheckoutCreations(invoiceId);
              expect(stripe.reconcileReservation).toHaveBeenCalledExactlyOnceWith(request, linkId, true, expect.any(Function));
              expect(await receipts().where({ event_id: abandoned.event_id }).first()).toBeUndefined();
              await expectDelayed();
            } else if (nestedInsertFailure) {
              const { StripePaymentProvider } = await import('../../../../ee/server/src/lib/payments/StripePaymentProvider');
              const adapter = new StripePaymentProvider(tenant);
              const create = vi.fn();
              const list = vi.fn().mockResolvedValue({ data: [], has_more: false }).mockResolvedValueOnce({
                data: [{
                  id: sessionId, customer: request.customer, status: 'complete', payment_status: 'unpaid',
                  payment_intent: { id: intentId, status: 'processing' },
                  amount_total: 50_000, currency: 'usd', metadata: request.metadata,
                }],
                has_more: true,
              });
              Object.assign(adapter, { stripe: {
                customers: { retrieve: vi.fn().mockResolvedValue({ id: request.customer }) },
                checkout: { sessions: { create, list } },
              } });
              stripe.reconcileReservation.mockReset().mockImplementation(adapter.submitReservedCheckout.bind(adapter));
              await db.raw(`
                CREATE FUNCTION fail_t022_nested_checkout_insert() RETURNS trigger LANGUAGE plpgsql AS $$
                BEGIN
                  IF EXISTS (
                    SELECT 1 FROM payment_webhook_events
                    WHERE tenant = NEW.tenant AND invoice_id = NEW.invoice_id AND event_type = NEW.event_type
                  ) THEN
                    RAISE EXCEPTION 'T022 nested receipt insert failed';
                  END IF;
                  RETURN NEW;
                END; $$;
                CREATE TRIGGER fail_t022_nested_checkout_insert BEFORE INSERT ON payment_webhook_events
                FOR EACH ROW WHEN (NEW.event_type = 'psa.checkout.credit_recovery_read')
                EXECUTE FUNCTION fail_t022_nested_checkout_insert();
              `);
              try {
                if (parentPromotionFailure) {
                  await db.raw(`
                    CREATE FUNCTION fail_t022_parent_checkout_promotion() RETURNS trigger LANGUAGE plpgsql AS $$
                    BEGIN RAISE EXCEPTION 'T022 parent receipt promotion failed'; END; $$;
                    CREATE TRIGGER fail_t022_parent_checkout_promotion BEFORE UPDATE ON payment_webhook_events
                    FOR EACH ROW WHEN (NEW.event_type = 'psa.checkout.credit_recovery_read' AND NEW.processed)
                    EXECUTE FUNCTION fail_t022_parent_checkout_promotion();
                  `);
                }
                await expect(service.recoverExpiredCheckoutCreations(invoiceId)).rejects.toThrow(parentPromotionFailure
                  ? 'T022 parent receipt promotion failed' : 'T022 nested receipt insert failed');
              } finally {
                await db.raw('DROP FUNCTION IF EXISTS fail_t022_parent_checkout_promotion() CASCADE');
                await db.raw('DROP FUNCTION fail_t022_nested_checkout_insert() CASCADE');
              }
              expect(list).toHaveBeenCalledExactlyOnceWith({ customer: request.customer, limit: 100 });
              if (parentPromotionFailure) {
                expect.soft(await row.clone().first()).toMatchObject({
                  status: 'creating', external_link_id: `creating:${linkId}`,
                  metadata: {
                    request, payment_intent: intentId,
                    creation_observation: { session_id: sessionId, payment_status: 'unpaid' },
                  },
                });
              }
              featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
              service = await PaymentService.create(tenant);
              await syncDue();
              await expectDelayed();
              expect(await db('algapay_command_outbox').where({ tenant }).first())
                .toMatchObject({ status: 'held_for_credit', payload: expect.not.objectContaining({ amount: expect.anything() }) });
              expect(list.mock.calls).toEqual([
                [{ customer: request.customer, limit: 100 }],
                [{ customer: request.customer, limit: 100 }],
              ]);
              expect(create).not.toHaveBeenCalled();
            } else if (creationPromotion) {
              await db.raw(`
                CREATE FUNCTION fail_t022_creation_receipt_promotion() RETURNS trigger LANGUAGE plpgsql AS $$
                BEGIN RAISE EXCEPTION 'T022 interrupted creation receipt promotion'; END; $$;
                CREATE TRIGGER fail_t022_creation_receipt_promotion BEFORE INSERT OR UPDATE ON payment_webhook_events
                FOR EACH ROW WHEN (NEW.event_type = 'psa.checkout.credit_recovery_read' AND NEW.processed)
                EXECUTE FUNCTION fail_t022_creation_receipt_promotion();
              `);
              try {
                await expect(service.recoverExpiredCheckoutCreations(invoiceId)).rejects.toThrow(/interrupted creation receipt promotion/);
                expect(await row.clone().first()).toMatchObject({
                  status: 'creating', external_link_id: `creating:${linkId}`,
                  metadata: {
                    payment_intent: intentId,
                    creation_observation: { session_id: sessionId, payment_status: 'paid' },
                  },
                });
                featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
                await syncDue();
              } finally {
                await db.raw('DROP FUNCTION fail_t022_creation_receipt_promotion() CASCADE');
              }
            } else {
              await db.raw(`
                CREATE FUNCTION fail_t022_lookup_link_write() RETURNS trigger LANGUAGE plpgsql AS $$
                BEGIN RAISE EXCEPTION 'T022 interrupted lookup link write'; END; $$;
                CREATE TRIGGER fail_t022_lookup_link_write AFTER UPDATE ON invoice_payment_links
                FOR EACH ROW WHEN (
                  NEW.metadata->>'payment_intent' = '${intentId}' OR
                  NEW.credit_recovery_checkout->>'payment_intent' = '${intentId}'
                ) EXECUTE FUNCTION fail_t022_lookup_link_write();
              `);
              try {
                if (creationLookup) {
                  await expect(service.recoverExpiredCheckoutCreations(invoiceId)).rejects.toThrow(/interrupted lookup link write/);
                  expect(stripe.reconcileReservation).toHaveBeenCalledExactlyOnceWith(request, linkId, true, expect.any(Function));
                } else {
                  expect((await deliverCheckoutEvent(linkId)).status).toBe(503);
                  expect(stripe.lookup).toHaveBeenCalledExactlyOnceWith(sessionId);
                }
              } finally {
                await db.raw('DROP FUNCTION fail_t022_lookup_link_write() CASCADE');
              }
            }
            if (!creationPromotion && !nestedInsertFailure) await syncDue();
            await expectDelayed();
            const reads = () => db('payment_webhook_events').where({
              tenant, invoice_id: invoiceId, event_type: 'psa.checkout.credit_recovery_read',
            });
            if (creationPromotion) {
              expect(await reads().where({ processed: true })).toEqual([]);
              expect(stripe.reconcileReservation).toHaveBeenCalledTimes(2);
              expect(stripe.reconcileReservation).toHaveBeenLastCalledWith(request, linkId, true, expect.any(Function));
              expect(await link()).toMatchObject({
                status: 'completed', external_link_id: sessionId, metadata: { payment_intent: intentId },
              });
            } else if (!parentPromotionFailure) {
              expect(await reads()).toMatchObject([{
                processed: true, event_data: { data: { object: { id: sessionId, payment_intent: intentId } } },
              }]);
            }
          }

          featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
          for (let pass = 0; pass < 2; pass++) {
            await syncDue();
            await expectDelayed();
          }
          const canceled: PaymentDetails = {
            ...omitted, paymentId: intentId, checkout: { ...omitted.checkout!, intentStatus: 'canceled' },
          };
          stripe.lookup.mockResolvedValue({ ...canceled, paymentId: 'pi_unrelated' });
          await syncDue();
          await expectDelayed();

          if (signedLookup || nestedInsertFailure) {
            expect(await service.processWebhookEvent({
              eventId: `evt_unrelated_${linkId}`, eventType: 'payment_intent.succeeded', provider: 'stripe',
              payload: {}, invoiceId: unrelated.invoiceId, paymentIntentId: 'pi_unrelated',
              amount: 1_000, currency: 'USD', status: 'succeeded',
            })).toMatchObject({ paymentRecorded: true });
            await syncDue();
            await expectDelayed();
          }

          if (paid) {
            if (signedLookup) {
              stripe.lookup.mockResolvedValue({
                ...processing, amount: paid, status: 'succeeded',
                checkout: { ...processing.checkout!, paymentStatus: 'paid', intentStatus: 'succeeded' },
              });
              await syncDue();
              await expectDelayed();
            }
            stripe.lookup.mockResolvedValue(omitted);
            const event = {
              eventId: `evt_${intentId}`, eventType: 'payment_intent.succeeded', provider: 'stripe' as const,
              payload: {}, invoiceId, paymentIntentId: intentId, amount: paid, currency: 'USD', status: 'succeeded' as const,
            };
            expect(await service.processWebhookEvent(event)).toMatchObject({ paymentRecorded: true });
            expect(await service.processWebhookEvent(event)).toMatchObject({ paymentRecorded: false });
          } else {
            stripe.lookup.mockResolvedValue(canceled);
          }
          await syncDue();
          expect(await link()).toMatchObject({
            status: paid ? 'completed' : 'expired', external_link_id: sessionId, credit_recovery_checkout: null,
          });
          const allocations = await db('credit_allocations').where({ tenant, invoice_id: invoiceId });
          expect(allocations.map((entry) => Number(entry.amount))).toEqual(paid === 50_000 ? [] : [5_000]);
        } else if (interruptedExpiration || beforeExpirationIO || activeDeliveryHold) {
          const service = await PaymentService.create(tenant);
          const omitted: PaymentDetails = {
            paymentId: sessionId, amount: activeDeliveryHold ? 45_000 : 50_000,
            status: 'cancelled', currency: 'USD', createdAt: host.clock.now(),
            checkout: { sessionId, status: 'expired', paymentStatus: 'unpaid', metadata: checkoutMetadata },
          };
          const receipt = () => db('payment_webhook_events').where({
            tenant, invoice_id: invoiceId, event_type: 'psa.checkout.credit_recovery_read',
          });
          const assertHeldForCredit = async () => {
            expect(await db('algapay_command_outbox').where({ tenant }).first())
              .toMatchObject({ status: 'held_for_credit', payload: expect.not.objectContaining({ amount: expect.anything() }) });
            expect((await delegation().first()).pending_amount_minor).toBeNull();
            expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
            expect(await resolveInvoiceCollectionOwner({ tenantId: tenant, invoiceId, purpose: 'autopay', knex: db }))
              .toMatchObject({ reason: 'credit-held' });
            await expectDelayed();
          };
          stripe.lookup.mockReset().mockResolvedValue(omitted);

          if (activeDeliveryHold) {
            featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, true);
            for (const [id, metadata] of [
              ['cs_other', checkoutMetadata],
              [sessionId, { ...checkoutMetadata, payment_link_id: randomUUID() }],
            ] as const) {
              await db('payment_webhook_events').insert({
                tenant, invoice_id: invoiceId, provider_type: 'stripe',
                external_event_id: `evt_${randomUUID()}`, event_type: 'checkout.session.completed',
                event_data: { data: { object: { id, metadata, payment_intent: 'pi_other', payment_status: 'unpaid' } } },
                processed: true, processing_status: 'completed',
              });
            }
            expect(await getInvoicePaymentLinkAction(invoiceId)).toMatchObject({ url: expect.stringContaining('/pay/') });
            stripe.lookup.mockResolvedValueOnce({
              ...omitted, paymentId: intentId, status: 'processing',
              checkout: { ...omitted.checkout!, status: 'complete', intentStatus: 'processing' },
            });
            expect(await service.getActivePaymentLink(invoiceId)).toBeNull();
            expect(await link()).toMatchObject({ status: 'active' });
            stripe.lookup.mockClear();
            const before = testRuntime.sendEmailBehavior.mock.calls.length;
            for (const enabled of [true, false]) {
              featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, enabled);
              expect.soft(await sendInvoiceEmailAction([invoiceId], undefined, undefined, { deliveryMode: 'local' }))
                .toMatchObject({ results: [{ success: false, reason: 'stripe-checkout-pending' }] });
              expect.soft(await getInvoicePaymentLinkAction(invoiceId)).toMatchObject({ reason: 'stripe-checkout-pending' });
            }
            expect(testRuntime.sendEmailBehavior).toHaveBeenCalledTimes(before);
            expect(stripe.lookup).not.toHaveBeenCalled();
            stripe.expire.mockRejectedValue(new Error('Stripe Checkout is already expired'));
          } else {
            featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, true);
            stripe.expire.mockImplementationOnce(async () => {
              await db.transaction(async (trx) => {
                await trx('invoices').where({ tenant, invoice_id: invoiceId }).forUpdate().noWait().first();
              });
              // The receipt must be visible to another connection before the provider call.
              expect.soft(await receipt()).toMatchObject([{
                processed: false, processing_status: 'processing',
                event_data: { data: { object: { id: sessionId, metadata: checkoutMetadata } } },
              }]);
              if (beforeExpirationIO) throw new Error('T022 interrupted before provider I/O');
              return { paymentIntentId: intentId };
            });
            if (interruptedExpiration) {
              await db.raw(`
                CREATE FUNCTION fail_t022_expiration_write() RETURNS trigger LANGUAGE plpgsql AS $$
                BEGIN RAISE EXCEPTION 'T022 expiration link write interrupted'; END; $$;
                CREATE TRIGGER fail_t022_expiration_write AFTER UPDATE ON invoice_payment_links
                FOR EACH ROW WHEN (NEW.metadata->>'expire_state' = 'awaiting_checkout_outcome')
                EXECUTE FUNCTION fail_t022_expiration_write();
              `);
            } else {
              stripe.lookup.mockRejectedValueOnce(new Error('T022 interrupted before provider I/O'));
            }
            try {
              expect(await service.expireActiveLinksForInvoice(invoiceId)).toEqual({ retired: 0, pending: 1 });
            } finally {
              if (interruptedExpiration) await db.raw('DROP FUNCTION fail_t022_expiration_write() CASCADE');
            }
            featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
            if (beforeExpirationIO) {
              await syncDue();
              await assertHeldForCredit();
              // The unused session is independently corroborated by a signed expiry.
              await deliverCheckoutEvent(linkId);
            } else {
              expect(await receipt()).toMatchObject([{
                processed: true, processing_status: 'completed',
                event_data: { data: { object: { id: sessionId, payment_intent: intentId } } },
              }]);
              for (let pass = 0; pass < 2; pass++) {
                await syncDue();
                await assertHeldForCredit();
              }
              stripe.lookup.mockResolvedValue({
                ...omitted, paymentId: 'pi_unrelated', checkout: { ...omitted.checkout!, intentStatus: 'canceled' },
              });
              await syncDue();
              await assertHeldForCredit();
            }
          }

          if (paid) {
            stripe.lookup.mockResolvedValue(omitted);
            const event = {
              eventId: `evt_${intentId}`, eventType: 'payment_intent.succeeded', provider: 'stripe' as const,
              payload: {}, invoiceId, paymentIntentId: intentId, amount: paid, currency: 'USD', status: 'succeeded' as const,
            };
            expect(await service.processWebhookEvent(event)).toMatchObject({ paymentRecorded: true });
            expect(await service.processWebhookEvent(event)).toMatchObject({ paymentRecorded: false });
          } else if (interruptedExpiration) {
            stripe.lookup.mockResolvedValue({
              ...omitted, paymentId: intentId, checkout: { ...omitted.checkout!, intentStatus: 'canceled' },
            });
          }
          await syncDue();
          await syncDue();
          expect(await link()).toMatchObject({ status: paid ? 'completed' : 'expired', external_link_id: sessionId });
          if (activeDeliveryHold) expect(await requests()).toEqual([]);
        } else if (interruptedPaidRead) {
          const status = scenario.split(' ')[1];
          const repeatedRead = scenario.includes('Checkout twice');
          const receiptOnly = scenario.includes('receipt-only');
          const beforeProvider = scenario.includes('before provider');
          const liveOwner = scenario.includes('with live owner');
          const conflictingHistory = scenario.includes('with conflicting history');
          await db('invoice_payment_links').where({ tenant, link_id: linkId }).update({
            status, completed_at: status === 'completed' ? new Date() : null,
            metadata: {
              ...(status === 'cancelled' ? { replaced: true } : {}),
              ...(status === 'expire_pending' ? { expire_state: 'awaiting_checkout_outcome' } : {}),
              ...(status === 'completed' ? { expire_state: 'confirmed' } : {}),
              ...(receiptOnly ? {} : { payment_intent: intentId }),
            },
          });
          const { StripePaymentProvider } = await import('../../../../ee/server/src/lib/payments/StripePaymentProvider');
          const customer = 'cus_t022_completed_delivery';
          const created = Math.floor(host.clock.now().getTime() / 1000) - 3600;
          const intent = { id: intentId, amount: paid, status: 'succeeded', currency: 'usd', customer };
          const session = {
            id: sessionId, mode: 'payment', status: 'complete', payment_status: 'paid', payment_intent: intent,
            amount_total: paid, currency: 'usd', customer: { id: customer }, metadata: checkoutMetadata,
            created, expires_at: created + 1800,
          };
          const retrieve = vi.fn().mockResolvedValue(session);
          const competing = { ...intent, id: `${intentId}_competing`, status: 'processing' };
          let competingPaid = false;
          const associations = vi.fn().mockImplementation(async ({ payment_intent }) => ({
            data: [{ ...session, customer, payment_intent, payment_status: payment_intent === intentId || competingPaid ? 'paid' : 'unpaid' }],
            has_more: false,
          }));
          const history = vi.fn().mockResolvedValue({ data: [intent], has_more: false });
          const adapter = new StripePaymentProvider(tenant);
          Object.assign(adapter, { stripe: {
            checkout: { sessions: { retrieve, list: associations } }, paymentIntents: { list: history },
          } });
          stripe.lookup.mockImplementation(adapter.getPaymentLinkStatus.bind(adapter));
          stripe.verifiedUnused.mockImplementation(adapter.getVerifiedUnusedCheckout.bind(adapter));

          featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, true);
          const service = await PaymentService.create(tenant);
          const { knex: receiptKnex } = service as unknown as { knex: Knex };
          const readStatus = () => service.getInvoicePaymentStatus(invoiceId).catch((error: Error) => error.message);
          const observations = () => db('payment_webhook_events').where({
            tenant, invoice_id: invoiceId, event_type: 'psa.checkout.credit_recovery_read',
          });
          let observationId: string | undefined;
          if (receiptOnly) {
            stripe.lookup.mockResolvedValueOnce({
              paymentId: intentId, amount: paid, currency: 'USD', status: 'processing', createdAt: host.clock.now(),
              checkout: {
                sessionId, status: 'complete', paymentStatus: 'unpaid', intentStatus: 'processing', metadata: checkoutMetadata,
              },
            });
            await readStatus();
            expect((await link()).metadata).not.toHaveProperty('payment_intent');
            const observation = await observations().where({ processed: true, processing_status: 'completed' }).first();
            expect(observation.event_data).toMatchObject({
              data: { object: { id: sessionId, payment_intent: intentId } },
            });
            observationId = observation.event_id;
            await interruptStripeCheckoutRead(
              receiptKnex, () => service.expireActiveLinksForInvoice(invoiceId), 'marker acknowledgement',
            );
            expect(await link()).toMatchObject({ status: 'expire_pending' });
            expect((await link()).metadata).not.toHaveProperty('payment_intent');
            expect(stripe.expire).not.toHaveBeenCalled();
          } else {
            expect(await interruptStripeCheckoutRead(
              receiptKnex, readStatus, beforeProvider ? 'ownership' : 'marker acknowledgement',
            )).toContain('interrupted Checkout read');
          }
          expect(retrieve).not.toHaveBeenCalled();
          const receipts = () => observations().where({ processed: false });
          const [interrupted] = await receipts();
          expect(interrupted).toMatchObject({ processing_status: 'processing' });
          if (receiptOnly) expect(interrupted.event_data).toMatchObject({
            checkout_read_with_known_intent: true, checkout_read_payment_intent: intentId,
          });
          if (beforeProvider) expect(interrupted.event_data).toHaveProperty('checkout_expiration_before_provider', true);
          else expect(interrupted.event_data).not.toHaveProperty('checkout_expiration_before_provider');

          featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
          expect(await service.processWebhookEvent({
            eventId: `evt_${intentId}`, eventType: 'payment_intent.succeeded', provider: 'stripe',
            payload: {}, invoiceId, paymentIntentId: intentId, amount: paid, currency: 'USD', status: 'succeeded',
          })).toMatchObject({ paymentRecorded: true });
          const exactReceipt = () => receipts().where({ event_id: interrupted.event_id }).first();
          if (afterDirectHandoff) {
            expect(await db('algapay_command_outbox').where({ tenant }).first()).toMatchObject({
              status: 'cancelled', last_error_code: 'direct_collection_before_publish',
            });
            const request = {
              expires_at: Math.floor(Date.now() / 1000) + 3600,
              line_items: [{ price_data: { currency: 'usd', unit_amount: 30_000 } }],
            };
            const replacement = {
              id: `cs_recovered_${randomUUID()}`, status: 'open', payment_status: 'unpaid',
              url: 'https://checkout.stripe.com/t022-recovered',
            };
            stripe.prepareCheckout.mockResolvedValueOnce(request);
            let replacementMetadata: Record<string, string> | undefined;
            stripe.reconcileReservation.mockImplementationOnce(async ({ metadata }) => {
              replacementMetadata = { ...checkoutMetadata, ...metadata };
              return { ...replacement, metadata: replacementMetadata };
            });
            stripe.lookup.mockImplementation(async (id) => id === replacement.id ? {
              paymentId: replacement.id, amount: 30_000, currency: 'USD', status: 'pending', createdAt: new Date(),
              checkout: {
                sessionId: replacement.id, url: replacement.url, status: 'open', paymentStatus: 'unpaid',
                metadata: replacementMetadata,
              },
            } : adapter.getPaymentLinkStatus(id));
            const retry = () => PaymentService.create(tenant).then((fresh) => fresh.getOrCreatePaymentLink(invoiceId));
            expect(await retry()).toMatchObject({ externalLinkId: replacement.id });
            expect(stripe.prepareCheckout).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ amount: 30_000 }));
            expect(await retry()).toMatchObject({ externalLinkId: replacement.id });
            expect(await db('invoice_payment_links').where({ tenant, external_link_id: replacement.id }).first())
              .toMatchObject({ status: 'active', amount: 30_000 });
            expect(await db('invoice_autopay_attempts').where({ tenant, invoice_id: invoiceId })).toEqual([]);
            expect(await exactReceipt()).toMatchObject({ processing_status: 'failed' });
            expect(await link()).toMatchObject({ status: 'completed', credit_recovery_checkout: null });
            expect(await requests()).toEqual([]);
            expect((await db('credit_allocations').where({ tenant, invoice_id: invoiceId })).map((row) => Number(row.amount))).toEqual([5_000]);
            const payments = await db('invoice_payments').where({ tenant, invoice_id: invoiceId });
            expect(payments.map((row) => [row.reference_number, Number(row.amount)])).toEqual([[intentId, paid]]);
            await InvoiceEmailHandler.handle('pg-t022-batch', job);
            await InvoiceEmailHandler.handle('pg-t022-batch', job);
            expect(testRuntime.sentEmails.map((email) => email.entityId)).toEqual([unrelated.invoiceId, invoiceId]);
            const { html, text } = testRuntime.sentEmails[1].templateProcessor ?? testRuntime.sentEmails[1];
            expect(html).toContain('$300.00');
            expect(text).toContain('$300.00');
            return;
          }
          const expectHeld = async () => {
            expect(await db('algapay_command_outbox').where({ tenant }).first()).toMatchObject({
              status: 'held_for_credit', payload: expect.not.objectContaining({ amount: expect.anything() }),
            });
            expect(await exactReceipt()).toMatchObject({ processing_status: 'processing' });
            if (status === 'cancelled') expect(await link()).toMatchObject({
              credit_recovery_checkout: { session_id: sessionId, payment_intent: intentId },
            });
            await expectDelayed();
          };

          if (scenario.includes('moved during history') || scenario.includes('mutated during history')) {
            expect(observationId).toBeDefined();
            const original = await observations().where({ event_id: observationId }).first('event_data');
            history.mockImplementationOnce(async () => {
              await observations().where({ event_id: observationId }).update({
                event_data: scenario.includes('moved during history')
                  ? db.raw("jsonb_set(event_data, '{data,object,id}', to_jsonb(?::text))", [`${sessionId}_other`])
                  : db.raw("jsonb_set(event_data, '{data,object,payment_status}', to_jsonb(?::text))", ['paid']),
              });
              return { data: [intent], has_more: false };
            });
            await syncDue();
            expect(history).toHaveBeenCalledOnce();
            for (let retry = 0; retry < 3; retry++) {
              if (retry > 0) await syncDue();
              await expectHeld();
              expect(await link()).toMatchObject({ status: 'expire_pending' });
            }
            await observations().where({ event_id: observationId }).update({ event_data: original.event_data });
          }
          if (!beforeProvider) {
            history.mockResolvedValueOnce({ data: [], has_more: false });
            await syncDue();
            await expectHeld();
            history.mockResolvedValueOnce({ data: [intent], has_more: true })
              .mockResolvedValueOnce({ data: [], has_more: true });
            await syncDue();
            await expectHeld();
          }
          if (repeatedRead) {
            // Pause between the scheduled worker's Checkout reconciliation
            // and its separate credit transaction. No link or receipt is edited.
            await service.reconcileCheckoutBeforeCreditRecovery(invoiceId);
            expect(await exactReceipt()).toMatchObject({ processing_status: 'failed' });
            expect(await link()).toMatchObject({ status: 'completed', credit_recovery_checkout: null });
            await expectDelayed();

            expect(await interruptStripeCheckoutRead(receiptKnex, readStatus, 'marker acknowledgement'))
              .toContain('interrupted Checkout read');
            const [secondRead] = await receipts().whereNot({ event_id: interrupted.event_id });
            expect(secondRead).toMatchObject({ processing_status: 'processing' });
            expect(secondRead.event_data).not.toHaveProperty('checkout_expiration_before_provider');
            await expectDelayed();

            const previousHistoryCalls = history.mock.calls.length;
            await syncDue();
            expect(history.mock.calls.length).toBeGreaterThan(previousHistoryCalls);
            expect(await receipts().where({ event_id: secondRead.event_id }).first())
              .toMatchObject({ processing_status: 'failed' });
          }
          if (liveOwner) {
            let entered!: () => void;
            let release!: () => void;
            const enteredRead = new Promise<void>((resolve) => { entered = resolve; });
            const releaseRead = new Promise<void>((resolve) => { release = resolve; });
            retrieve.mockImplementationOnce(async () => {
              entered();
              await releaseRead;
              return session;
            });
            const reader = readStatus();
            try {
              await Promise.race([enteredRead, reader.then(() => { throw new Error('Checkout reader exited before Stripe'); })]);
              const live = await receipts().whereNot({ event_id: interrupted.event_id }).first();
              expect(live.event_data).not.toHaveProperty('checkout_expiration_before_provider');
              await syncDue();
              await expectHeld();
              expect(await receipts().where({ event_id: live.event_id }).first()).toMatchObject({ processing_status: 'processing' });
            } finally {
              release();
              await reader;
            }
          }
          if (scenario.includes(' direct charge') || scenario.includes('unidentified charge')) {
            const identified = scenario.includes('unrelated direct charge');
            const direct = {
              ...intent, id: `pi_direct_${randomUUID()}`, amount: 1_000, created: session.expires_at,
              metadata: identified ? { tenant_id: tenant, invoice_id: unrelated.invoiceId } : {},
            };
            associations.mockImplementation(async ({ payment_intent }) => ({
              data: payment_intent === direct.id ? [] : [{ ...session, customer, payment_intent }],
              has_more: false,
            }));
            if (identified) {
              const attemptId = randomUUID();
              const { profileId, methodId } = await seedDirectCard(unrelated.clientId, customer);
              const postingBeforeAttemptUpdate = scenario.includes('before attempt update');
              await db('invoice_autopay_attempts').insert({
                tenant, attempt_id: attemptId, invoice_id: unrelated.invoiceId, billing_profile_id: profileId,
                payment_method_id: methodId, attempt_number: 1, scheduled_for: new Date(),
                status: postingBeforeAttemptUpdate ? 'processing' : 'succeeded',
                amount: direct.amount, currency: 'USD', provider_type: 'stripe',
                payment_intent_id: postingBeforeAttemptUpdate ? null : direct.id,
                idempotency_key: attemptId,
              });
              Object.assign(direct.metadata, { autopay_attempt_id: attemptId });
              expect(await service.recordAutoPaySuccess({
                attemptId, invoiceId: unrelated.invoiceId, paymentIntentId: direct.id,
                amount: direct.amount, currency: 'USD',
              })).toMatchObject({ paymentRecorded: true });
              expect(await db('invoice_payments').where({ tenant, reference_number: direct.id }).first())
                .toMatchObject({ invoice_id: unrelated.invoiceId });
              if (postingBeforeAttemptUpdate) {
                expect(await db('invoice_autopay_attempts').where({ tenant, attempt_id: attemptId }).first())
                  .toMatchObject({ status: 'processing', payment_intent_id: null });
              }
            }
            history.mockResolvedValue({ data: [intent, direct], has_more: false });
            if (!identified) {
              await syncDue();
              await expectHeld();
              expect(await observations().whereRaw("event_data #>> '{data,object,payment_intent}' = ?", [direct.id]).first())
                .toBeDefined();
              history.mockResolvedValue({ data: [intent], has_more: false });
              await syncDue();
              await expectHeld();
              return;
            }
          }
          if (conflictingHistory) {
            const firstPage = scenario.includes('on first page');
            if (firstPage) history.mockResolvedValueOnce({ data: [competing, intent], has_more: false });
            else history.mockResolvedValueOnce({ data: [intent], has_more: true })
              .mockResolvedValueOnce({ data: [competing], has_more: false });
            await syncDue();
            await expectHeld();
            if (!firstPage) expect(history).toHaveBeenCalledWith(expect.objectContaining({ starting_after: intentId }));
            expect(await db('payment_webhook_events').where({ tenant, invoice_id: invoiceId, processed: true })
              .whereRaw("event_data #>> '{data,object,payment_intent}' = ?", [competing.id]).first()).toBeDefined();
            await syncDue();
            await expectHeld();
            if (!twoPayments) return;
            competing.status = 'succeeded';
            competingPaid = true;
            if (firstPage) retrieve.mockResolvedValue({ ...session, payment_intent: competing });
            history.mockResolvedValue({ data: [intent, competing], has_more: false });
            await syncDue();
            await expectHeld();
            expect(await service.processWebhookEvent({
              eventId: `evt_${competing.id}`, eventType: 'payment_intent.succeeded', provider: 'stripe',
              payload: {}, invoiceId, paymentIntentId: competing.id, amount: paid, currency: 'USD', status: 'succeeded',
            })).toMatchObject({ paymentRecorded: true });
          }
          await syncDue();
          expect(await exactReceipt()).toMatchObject({ processing_status: 'failed' });
          expect(await link()).toMatchObject({ status: 'completed', credit_recovery_checkout: null });
          if (beforeProvider) expect(history).not.toHaveBeenCalled();
          else expect(associations).toHaveBeenCalledWith({ payment_intent: intentId, limit: 1 });
        } else if (liveRead || completedUnpaid) {
          // Exercise active recovery with the flag on and legacy recovery
          // after the flag has been rolled back.
          if (liveRead && !legacy) featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, true);
          const amountlessHold = async () => {
            const command = await db('algapay_command_outbox')
              .where({ tenant }).whereRaw("payload->>'invoice_id' = ?", [invoiceId]).first();
            expect(command).toMatchObject({ status: 'held_for_credit' });
            expect(command.payload).not.toHaveProperty('amount');
            expect(await db('algapay_invoice_delegations').where({ tenant, invoice_id: invoiceId }).first())
              .toMatchObject({ pending_amount_minor: null });
            expect(await (await PaymentService.create(tenant)).getOrCreatePaymentLink(invoiceId)).toBeNull();
            expect(await resolveInvoiceCollectionOwner({ tenantId: tenant, invoiceId, purpose: 'autopay', knex: db }))
              .toMatchObject({ reason: 'credit-held' });
            await expectDelayed();
          };

          if (liveRead) {
            const processing: PaymentDetails = {
              paymentId: intentId, amount: 50_000, currency: 'USD', status: 'processing', createdAt: host.clock.now(),
              checkout: {
                sessionId, status: 'complete', paymentStatus: 'unpaid', intentStatus: 'processing',
                metadata: checkoutMetadata,
              },
            };
            const omitted: PaymentDetails = {
              ...processing, paymentId: sessionId, status: 'cancelled',
              checkout: { ...processing.checkout!, status: 'expired', intentStatus: undefined },
            };
            let reachedBarrier!: () => void;
            let releaseBarrier!: () => void;
            const reached = new Promise<void>((resolve) => { reachedBarrier = resolve; });
            const released = new Promise<void>((resolve) => { releaseBarrier = resolve; });
            const prototype = PaymentService.prototype as unknown as {
              readProtectedCheckoutStatus: (...args: unknown[]) => Promise<PaymentDetails | null>;
            };
            const verify = prototype.readProtectedCheckoutStatus;
            stripe.lookup.mockReset().mockResolvedValueOnce(processing).mockResolvedValue(omitted);
            const pause = vi.spyOn(prototype, 'readProtectedCheckoutStatus').mockImplementationOnce(async function (
              this: typeof prototype, ...args
            ) {
              const result = await verify.apply(this, args);
              reachedBarrier();
              await released;
              return result;
            });
            // Use the same scheduled recovery entry point with distinct service
            // instances, while B also runs the outbox dispatch.
            const workerA = recoverAlgaPayInvoiceCredit(db, tenant, host.clock.now());
            try {
              await Promise.race([reached, workerA.then(() => {
                throw new Error('Worker A finished before receiving Stripe evidence');
              })]);
              expect((await deliverCheckoutEvent(linkId)).status).toBe(503);
              stripe.lookup.mockClear();
              await syncDue();
              expect(stripe.lookup).toHaveBeenCalledWith(sessionId);
              await amountlessHold();
              if (conflictingCompletion) {
                const otherIntent = 'pi_other_bank';
                expect((await deliverCheckoutEvent(linkId, otherIntent)).status).toBe(200);
                stripe.lookup.mockResolvedValue({
                  ...processing, paymentId: otherIntent, status: 'cancelled',
                  checkout: { ...processing.checkout!, intentStatus: 'canceled' },
                });
                await syncDue();
                expect(await db('payment_webhook_events').where({
                  tenant, invoice_id: invoiceId, event_type: 'psa.checkout.credit_recovery_read', processed: false,
                })).toMatchObject([{ processed: false, processing_status: 'processing' }]);
                await amountlessHold();
              }
            } finally {
              releaseBarrier();
              await workerA;
              pause.mockRestore();
            }
            expect(await db('payment_webhook_events').where({
              tenant, invoice_id: invoiceId, event_type: 'psa.checkout.credit_recovery_read', processed: true,
            }).first()).toMatchObject({
              event_data: { data: { object: { id: sessionId, payment_intent: intentId } } },
            });
            await syncDue();
            await amountlessHold();
            stripe.lookup.mockResolvedValue({
              ...omitted, paymentId: intentId, checkout: { ...omitted.checkout!, intentStatus: 'canceled' },
            });
          } else {
            const { StripePaymentProvider } = await import('../../../../ee/server/src/lib/payments/StripePaymentProvider');
            const adapter = new StripePaymentProvider(tenant);
            const session = {
              id: sessionId, status: 'complete', payment_status: 'unpaid', amount_total: 50_000,
              currency: 'usd', created: 1_750_000_000, metadata: checkoutMetadata,
            };
            const intent = {
              id: intentId, status: 'processing', amount: 50_000, currency: 'usd', created: session.created,
            };
            const retrieve = vi.fn().mockResolvedValue({ ...session, payment_intent: intent });
            Object.assign(adapter, { stripe: { checkout: { sessions: { retrieve } } } });
            stripe.lookup.mockReset().mockImplementation(adapter.getPaymentLinkStatus.bind(adapter));
            if (receiptFallback) {
              // Leave the first reservation abandoned, then persist the
              // processing intent only through the link-write fallback.
              const interrupted = vi.spyOn(PaymentService.prototype as unknown as {
                readProtectedCheckoutStatus: () => Promise<PaymentDetails | null>;
              }, 'readProtectedCheckoutStatus').mockRejectedValueOnce(new Error('T022 stopped before Stripe lookup'));
              try {
                await syncDue();
                expect(retrieve).not.toHaveBeenCalled();
              } finally {
                interrupted.mockRestore();
              }
              await amountlessHold();
              await db.raw(`
                CREATE FUNCTION fail_t022_receipt_write() RETURNS trigger LANGUAGE plpgsql AS $$
                BEGIN RAISE EXCEPTION 'T022 receipt unavailable'; END; $$;
                CREATE TRIGGER fail_t022_receipt_write AFTER UPDATE ON payment_webhook_events
                FOR EACH ROW WHEN (NEW.event_type = 'psa.checkout.credit_recovery_read' AND NEW.processed)
                EXECUTE FUNCTION fail_t022_receipt_write();
              `);
              try {
                await syncDue();
              } finally {
                await db.raw('DROP FUNCTION fail_t022_receipt_write() CASCADE');
              }
              expect(await db('payment_webhook_events').where({ tenant, invoice_id: invoiceId }))
                .toMatchObject([{ event_type: 'psa.checkout.credit_recovery_read', processed: false, processing_status: 'processing' }]);
            } else {
              await syncDue();
            }
            expect(await link()).toMatchObject(legacy
              ? { credit_recovery_checkout: { session_id: sessionId, payment_intent: intentId } }
              : { status: 'expire_pending', metadata: { payment_intent: intentId } });
            await amountlessHold();

            const canceled = { ...intent, status: 'canceled' };
            for (const evidence of [
              { ...session, status: 'open', payment_intent: canceled },
              { ...session, payment_intent: { ...canceled, id: 'pi_unrelated' } },
              { ...session, payment_intent: intentId },
              { ...session, payment_intent: null },
            ]) {
              retrieve.mockResolvedValue(evidence);
              await syncDue();
              await amountlessHold();
            }
            if (paid) {
              retrieve.mockResolvedValue({
                ...session, payment_status: 'paid', payment_intent: { ...intent, status: 'succeeded', amount: paid },
              });
              await syncDue();
              await amountlessHold();
              const service = await PaymentService.create(tenant);
              expect(await service.processWebhookEvent({
                eventId: `evt_${intentId}`, eventType: 'payment_intent.succeeded', provider: 'stripe',
                payload: {}, invoiceId, paymentIntentId: intentId, amount: paid, currency: 'USD', status: 'succeeded',
              })).toMatchObject({ paymentRecorded: true });
            } else {
              retrieve.mockResolvedValue({ ...session, payment_intent: canceled });
            }
          }
          await syncDue();
          expect(await link()).toMatchObject({ status: paid ? 'completed' : 'expired', external_link_id: sessionId });
        } else if (abandonedRead) {
          const receipts = () => db('payment_webhook_events').where({
            tenant, invoice_id: invoiceId, event_type: 'psa.checkout.credit_recovery_read',
          });
          stripe.lookup.mockReset();
          // The scheduled read has committed its reservation when this method
          // runs. Interrupt it before calling the provider.
          const interrupted = vi.spyOn(PaymentService.prototype as unknown as {
            readProtectedCheckoutStatus: () => Promise<PaymentDetails | null>;
          }, 'readProtectedCheckoutStatus').mockRejectedValue(new Error('T022 stopped before Stripe lookup'));
          try {
            await syncDue();
            await syncDue();
            expect(stripe.lookup).not.toHaveBeenCalled();
            expect(await receipts()).toMatchObject([
              { processed: false, processing_status: 'processing' },
              { processed: false, processing_status: 'processing' },
            ]);
          } finally {
            interrupted.mockRestore();
          }
          await expectDelayed();
          const closed: PaymentDetails = {
            paymentId: sessionId, amount: 50_000, currency: 'USD', status: 'cancelled', createdAt: host.clock.now(),
            checkout: { sessionId, status: 'expired', paymentStatus: 'unpaid', metadata: checkoutMetadata },
          };
          stripe.lookup.mockResolvedValue(closed);
          await syncDue();
          await expectDelayed();

          expect((await deliverCheckoutEvent(randomUUID())).status).toBe(legacy ? 503 : 200);
          await syncDue();
          await expectDelayed();

          stripe.lookup.mockRejectedValue(new Error('Stripe unavailable'));
          expect((await deliverCheckoutEvent(linkId)).status).toBe(503);
          await syncDue();
          await expectDelayed();

          stripe.lookup.mockResolvedValue({
            ...closed, paymentId: 'pi_unrelated', checkout: { ...closed.checkout!, intentStatus: 'canceled' },
          });
          await syncDue();
          await expectDelayed();

          stripe.lookup.mockResolvedValue(closed);
          if (pendingCompletion) {
            expect((await deliverCheckoutEvent(linkId, 'pi_pending_bank')).status).toBe(200);
            expect(await db('payment_webhook_events').where({
              tenant, invoice_id: invoiceId, event_type: 'checkout.session.completed',
            }).first()).toMatchObject({
              processed: true,
              event_data: { data: { object: { payment_status: 'unpaid', payment_intent: 'pi_pending_bank' } } },
            });
            await syncDue();
            await expectDelayed();

            const cancellation = {
              ...closed, checkout: { ...closed.checkout!, intentStatus: 'canceled' },
            };
            stripe.lookup.mockResolvedValue({ ...cancellation, paymentId: 'pi_unrelated' });
            await syncDue();
            await expectDelayed();

            if (paid) {
              stripe.lookup.mockResolvedValue(closed);
              const paymentService = await PaymentService.create(tenant);
              expect(await paymentService.processWebhookEvent({
                eventId: `evt_${randomUUID()}`, eventType: 'payment_intent.succeeded', provider: 'stripe',
                payload: {}, invoiceId, paymentIntentId: 'pi_pending_bank',
                amount: paid, currency: 'USD', status: 'succeeded',
              })).toMatchObject({ paymentRecorded: true });
            } else {
              stripe.lookup.mockResolvedValue({ ...cancellation, paymentId: 'pi_pending_bank' });
            }
          }
          await syncDue();
          expect(await link()).toMatchObject({ status: paid ? 'completed' : 'expired', external_link_id: sessionId });
          expect(await receipts()).toHaveLength(2);
        } else {
          stripe.lookup.mockReset().mockResolvedValue({
            paymentId: sessionId, amount: paid || 50_000, currency: 'USD', status: 'pending', createdAt: host.clock.now(),
            checkout: { sessionId, status: 'open', paymentStatus: 'unpaid', metadata: checkoutMetadata },
          }).mockImplementationOnce(async () => {
            await db('invoice_payment_links').where({ tenant, link_id: linkId })
              .update({ metadata: { replaced: false } });
            return {
              paymentId: sessionId, amount: paid || 50_000, currency: 'USD',
              status: 'cancelled', createdAt: host.clock.now(),
              checkout: { sessionId, status: 'expired', paymentStatus: 'unpaid', metadata: checkoutMetadata },
            };
          });
          await syncDue();
          expect(await link()).toMatchObject({ status: 'cancelled', metadata: { replaced: false } });
          await expectDelayed();
          stripe.lookup.mockClear();
          await syncDue();
          expect(stripe.lookup).toHaveBeenCalledExactlyOnceWith(sessionId);
          await expectDelayed();

          const omittedIntent = {
            paymentId: sessionId, amount: paid || 50_000, currency: 'USD', status: 'cancelled' as const,
            createdAt: host.clock.now(),
            checkout: {
              sessionId, status: 'expired' as const, paymentStatus: 'unpaid' as const, metadata: checkoutMetadata,
            },
          };
          stripe.lookup.mockResolvedValue({
            ...omittedIntent, paymentId: intentId, status: 'processing',
            checkout: { ...omittedIntent.checkout, intentStatus: 'processing' },
          });
          await syncDue();
          expect(await link()).toMatchObject({
            credit_recovery_checkout: { session_id: sessionId, payment_intent: intentId },
          });
          stripe.lookup.mockResolvedValue(omittedIntent);
          await syncDue();
          await expectDelayed();
          await syncDue();
          await expectDelayed();

          stripe.lookup.mockResolvedValue({
            ...omittedIntent, paymentId: intentId, status: paid ? 'succeeded' : 'cancelled',
            checkout: paid
              ? { ...omittedIntent.checkout, status: 'complete', paymentStatus: 'paid', intentStatus: 'succeeded' }
              : { ...omittedIntent.checkout, intentStatus: 'canceled' },
          });
          await syncDue();
          if (paid) {
            expect(await link()).toMatchObject({
              status: 'completed', metadata: { expire_state: 'confirmed', payment_intent: intentId },
            });
            await expectDelayed();
            const paymentService = await PaymentService.create(tenant);
            expect(await paymentService.processWebhookEvent({
              eventId: `evt_${intentId}`, eventType: 'checkout.session.completed', provider: 'stripe',
              payload: {}, invoiceId, externalLinkId: sessionId, paymentIntentId: intentId,
              amount: paid, currency: 'USD', status: 'succeeded',
            })).toMatchObject({ paymentRecorded: true });
            await syncDue();
          } else {
            expect(await link()).toMatchObject({ status: 'expired', external_link_id: sessionId });
          }
        }
        await syncDue();
        await InvoiceEmailHandler.handle('pg-t022-batch', job);
        await InvoiceEmailHandler.handle('pg-t022-batch', job);
        const balance = Math.max(0, 45_000 - (twoPayments ? 2 : 1) * paid);
        if (abandonedRead || liveRead || completedUnpaid || interruptedPaidRead) {
          const allocations = await db('credit_allocations').where({ tenant, invoice_id: invoiceId });
          expect(allocations.map((entry) => Number(entry.amount))).toEqual([5_000]);
          const payments = await db('invoice_payments').where({ tenant, invoice_id: invoiceId });
          expect(payments.map((entry) => Number(entry.amount))).toEqual(twoPayments ? [paid, paid] : paid ? [paid] : []);
          if (twoPayments) expect(new Set(payments.map((entry) => entry.reference_number)).size).toBe(2);
          expect(await db('invoice_payment_links').where({ tenant, invoice_id: invoiceId }).pluck('link_id'))
            .toEqual([linkId]);
        }
        expect(await requests()).toEqual(balance && !activeDeliveryHold ? [expect.objectContaining({ amount: balance })] : []);
        expect(testRuntime.sentEmails.map((email) => email.entityId)).toEqual([unrelated.invoiceId, invoiceId]);
        expect(await delayedDetail()).toEqual([expect.objectContaining({
          detail_id: delay.detail_id, status: 'completed',
        })]);
        expect((await delayedDetail().first()).metadata).not.toHaveProperty('deliveryDelayReason');
        const { html, text } = testRuntime.sentEmails[1].templateProcessor ?? testRuntime.sentEmails[1];
        if (balance) {
          for (const body of [html, text]) {
            expect(body).toContain(`$${(balance / 100).toFixed(2)}`);
            expect(body).not.toContain('$500.00');
            if (interruptedPaidRead) {
              expect(body).not.toContain('$450.00');
              expect(body).not.toContain('$350.00');
            }
          }
        } else {
          expect(await db('invoices').where({ tenant, invoice_id: invoiceId }).first())
            .toMatchObject({ status: 'paid' });
          // Settled invoices show the paid receipt amount without a collection link.
          expect(html).toContain(activeDeliveryHold ? '$450.00' : '$500.00');
          expect(text).toContain(activeDeliveryHold ? '$450.00' : '$500.00');
          expect(html).not.toContain('Pay invoice');
          expect(text).not.toContain('Pay invoice');
        }
      } finally {
        vi.unstubAllEnvs();
      }
      return;
    }

    // The action has already read the $500 invoice by the time the worker
    // commits recovery. The email must use the committed balance anyway.
    testRuntime.afterInvoiceRead = async () => {
      await recoverAlgaPayInvoiceCredit(db, tenant, host.clock.now());
      await makeEngine().dispatchOutbox(tenant, connectionId);
    };
    expect(await sendInvoiceEmailAction([invoiceId])).toMatchObject({ successCount: 1 });
    const [interactiveEmail] = testRuntime.sentEmails.splice(1);
    expect(interactiveEmail.entityId).toBe(invoiceId);
    if (scenario === 'bank pending') {
      await db('algapay_invoice_delegations').where({ tenant, invoice_id: invoiceId })
        .update({ state: 'collection_pending' });
      await InvoiceEmailHandler.handle('pg-t022-batch', job);
      await InvoiceEmailHandler.handle('pg-t022-batch', job);
      expect(testRuntime.sentEmails.map((email) => email.entityId)).toEqual([unrelated.invoiceId]);
      expect(await delayedDetail()).toEqual([expect.objectContaining({
        detail_id: delay.detail_id, status: 'completed',
        metadata: expect.objectContaining({ invoiceId, invoiceNumber, deliveryStatus: 'suppressed' }),
      })]);
      expect((await delayedDetail().first()).metadata).not.toHaveProperty('deliveryDelayReason');
      expect((await getMonitoredHistory()).steps.find((step) => step.id === delay.detail_id))
        .toMatchObject({ status: 'completed', metadata: { deliverySuppressionReason: 'bank-payment-pending' } });
      const { html } = await getMonitoredHistory();
      expect(html).toContain('Email skipped because a bank payment is pending.');
      expect(html).not.toContain(delayText);
      expect(await db('jobs').where({ tenant, job_id: job.jobServiceId }).first())
        .toMatchObject({ status: 'completed' });
      return;
    }

    if (scenario === 'delivery failure') {
      testRuntime.sendEmailBehavior.mockResolvedValueOnce({
        success: false, queued: false, error: 'Synthetic transport rejection',
      });
      await expect(InvoiceEmailHandler.handle('pg-t022-batch', job)).rejects.toThrow('Synthetic transport rejection');
      expect(await delayedDetail()).toEqual([expect.objectContaining({
        detail_id: delay.detail_id, status: 'failed',
        metadata: expect.objectContaining({ invoiceId, error: expect.stringContaining('Synthetic transport rejection') }),
      })]);
      expect((await delayedDetail().first()).metadata).not.toHaveProperty('deliveryDelayReason');
      expect((await getMonitoredHistory()).steps.find((step) => step.id === delay.detail_id))
        .toMatchObject({ status: 'failed' });
      expect((await getMonitoredHistory()).html).not.toContain(delayText);
      expect(testRuntime.sentEmails.pop()?.entityId).toBe(invoiceId);
    }
    await InvoiceEmailHandler.handle('pg-t022-batch', job);
    await InvoiceEmailHandler.handle('pg-t022-batch', job);

    expect(await db('jobs').where({ tenant, job_id: job.jobServiceId }).first()).toMatchObject({
      status: 'completed',
    });
    expect(testRuntime.sentEmails.map((email) => email.entityId)).toEqual([
      unrelated.invoiceId, invoiceId,
    ]);
    expect(await delayedDetail()).toEqual([expect.objectContaining({
      detail_id: delay.detail_id, status: 'completed',
    })]);
    expect((await delayedDetail().first()).metadata).not.toHaveProperty('deliveryDelayReason');
    const deliveredHistory = await getMonitoredHistory();
    expect(deliveredHistory.steps.find((step) => step.id === delay.detail_id)).toMatchObject({ status: 'completed' });
    expect(deliveredHistory.steps.find((step) => step.id === delay.detail_id)?.metadata).toBeUndefined();
    expect(deliveredHistory.html).not.toContain(invoiceNumber);
    expect(deliveredHistory.html).not.toContain('Automatic credit is still being resolved');
    for (const email of [interactiveEmail, testRuntime.sentEmails[1]]) {
      const { html, text } = email.templateProcessor ?? email;
      expect(html).toContain('$450.00');
      expect(text).toContain('$450.00');
      expect(html).not.toContain('$500.00');
      expect(text).not.toContain('$500.00');
    }
  });

  it('T022 holds the invoice email and the payment request while automatic credit fails, then sends each once for $450', async () => {
    const tenant = await createTenant(db, 'T022 Failed Credit Hold');
    const userId = await seedTenantUser(tenant);
    testRuntime.tenant = tenant;
    testRuntime.userId = userId;
    await seedLocalSmtpSender(tenant);
    const { connectionId, remoteConnectionId } = await connectTenant(tenant, { card: true });
    const { invoiceId, clientId, invoiceNumber } = await seedDraftInvoice(tenant, {
      billingEmail: 'failed-credit@example.test',
      totalAmount: 50_000,
    });
    await seedCreditEligibleCharge(tenant, invoiceId, 50_000);
    await seedCredit(tenant, clientId, 5_000);
    await db.transaction((trx) => finalizeInvoiceWithKnex(invoiceId, trx, tenant, null));

    const command = () => db('algapay_command_outbox').where({ tenant }).whereRaw("payload->>'invoice_id' = ?", [invoiceId]).first();
    const allocations = () => db('credit_allocations').where({ tenant, invoice_id: invoiceId });
    const requests = async () => (
      await stateView<Array<PaymentRequest & { connection_id: string }>>('payment-requests')
    ).filter((request) => request.connection_id === remoteConnectionId);
    const emails = () => testRuntime.sentEmails.filter((email) => email.entityId === invoiceId);
    const sync = async () => {
      host.clock.advance(60_001);
      await makeEngine().runTenantSync(tenant);
    };

    const job = buildJobData(tenant, userId, [invoiceId], { deliveryMode: 'local' });
    await db('jobs').insert({
      tenant, job_id: job.jobServiceId, user_id: userId, type: 'invoice_email', status: 'processing',
    });
    testRuntime.useRealJobService = true;
    const send = () => InvoiceEmailHandler.handle('pg-t022-failed-credit', job);

    await db.raw(`
      CREATE FUNCTION fail_t022_credit_write() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'T022 credit write failed'; END; $$;
      CREATE TRIGGER fail_t022_credit_write BEFORE UPDATE ON credit_tracking
      FOR EACH ROW WHEN (NEW.remaining_amount < OLD.remaining_amount) EXECUTE FUNCTION fail_t022_credit_write();
    `);
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        await sync();
        expect(await requests()).toEqual([]);
        expect(await command()).toMatchObject({
          status: 'held_for_credit', last_error_code: 'automatic_credit_resolution_failed',
        });
        expect(await allocations()).toEqual([]);
        await expect(send()).rejects.toThrow(`Delivery for Invoice #${invoiceNumber} is delayed.`);
        await sync();
        expect(emails()).toEqual([]);
        expect(await requests()).toEqual([]);
      }
    } finally {
      await db.raw('DROP TRIGGER fail_t022_credit_write ON credit_tracking');
      await db.raw('DROP FUNCTION fail_t022_credit_write()');
    }

    const expectSentOnce = async () => {
      expect((await allocations()).map((row) => Number(row.amount))).toEqual([5_000]);
      expect((await requests()).map((request) => request.amount_remaining)).toEqual([45_000]);
      expect(emails()).toHaveLength(1);
      const { html, text } = emails()[0].templateProcessor ?? emails()[0];
      for (const body of [html, text]) {
        expect(body).toContain('$450.00');
        expect(body).not.toContain('$500.00');
      }
    };
    await sync();
    await send();
    await expectSentOnce();

    await sync();
    await send();
    await expectSentOnce();
  });

  it('T003 local sender preferred + localized single/batch sends + local feedback reporting (delivered/bounced/delayed) + queued delay gating', async () => {
    const tenant = await createTenant(db, `T003 Local ${randomUUID().slice(0, 6)}`);
    const userId = await seedTenantUser(tenant);
    testRuntime.tenant = tenant;
    testRuntime.userId = userId;

    await seedLocalSmtpSender(tenant);
    const { connectionId, remoteConnectionId } = await connectTenant(tenant, {
      ach_debit: true,
      card: true,
      delegated_delivery: true,
      pdf_transfer: true,
    });

    // Recipient prefers German locale ('de')
    testRuntime.recipientLocaleByEmail.set('buchhaltung@kunde.example', 'de');
    testRuntime.recipientLocaleByEmail.set('batch-de@kunde.example', 'de');

    const single = await seedDraftInvoice(tenant, {
      billingEmail: 'buchhaltung@kunde.example',
      totalAmount: 123456,
      currencyCode: 'EUR',
      algapayPreferences: { share_contact: true, share_pdf: true },
    });
    const batch = await seedDraftInvoice(tenant, {
      billingEmail: 'batch-de@kunde.example',
      totalAmount: 54321,
      currencyCode: 'EUR',
      algapayPreferences: { share_contact: true, share_pdf: true },
    });

    const singleDel = await finalizeAndPublish(tenant, connectionId, single.invoiceId);
    const batchDel = await finalizeAndPublish(tenant, connectionId, batch.invoiceId);

    // 1. Interactive single send in automatic mode prefers configured local sender
    testRuntime.sendEmailBehavior.mockResolvedValueOnce({
      success: true,
      queued: false,
      providerMessageId: 're_local_single_1',
    });
    const singleResult: any = await sendInvoiceEmailAction([single.invoiceId]);
    expect(singleResult.successCount).toBe(1);
    expect(singleResult.results[0]).toMatchObject({
      success: true,
      deliveryOwner: 'psa',
      deliveryStatus: 'sent',
    });
    expect(testRuntime.sentEmails).toHaveLength(1);
    // German currency formatting (comma decimal separator) + hosted payment link
    expect(testRuntime.sentEmails[0].html).toContain('1.234,56');
    expect(testRuntime.sentEmails[0].html).toContain(singleDel.hosted_url);
    expect(await isInvoiceDocumentClientVisible(tenant, single.invoiceId)).toBe(true);

    const singleDeliveryRow = await db('algapay_delivery_records')
      .where({ tenant, delegation_id: singleDel.delegation_id, communication_key: 'original' })
      .first();
    expect(singleDeliveryRow).toMatchObject({
      owner: 'psa',
      status: 'sent',
      provider_message_id: 're_local_single_1',
      resend_count: 0,
    });
    expect(singleDeliveryRow.acknowledged_at).toBeTruthy();

    // 1b. Local retry (isResend omitted/false) on an already-acknowledged local send
    // short-circuits cleanly with ZERO duplicate emails on both interactive and batch paths.
    const localRetryRes: any = await sendInvoiceEmailAction([single.invoiceId]);
    expect(localRetryRes.successCount).toBe(1);
    expect(localRetryRes.results[0]).toMatchObject({
      success: true,
      deliveryOwner: 'psa',
      sendReference: singleDeliveryRow.send_reference,
      deliveryStatus: 'sent',
    });
    expect(testRuntime.sentEmails).toHaveLength(1);

    await InvoiceEmailHandler.handle(
      'pg-local-retry-1',
      buildJobData(tenant, userId, [single.invoiceId]),
    );
    expect(testRuntime.sentEmails).toHaveLength(1);

    // Dispatch outbox -> reports POST /deliveries (owner: 'psa') to simulator
    const engine = makeEngine();
    const outbox1 = await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });
    expect(outbox1.succeeded).toBe(1);

    const remoteDeliveries1 = (
      await stateView<Array<DeliveryRecord & { connection_id: string }>>('deliveries')
    ).filter((d) => d.connection_id === remoteConnectionId && d.send_reference === singleDeliveryRow.send_reference);
    expect(remoteDeliveries1).toHaveLength(1);
    expect(remoteDeliveries1[0]).toMatchObject({ owner: 'psa', status: 'sent' });

    // Report local feedback: delayed -> bounced -> delivered via billing seam (simulating Resend webhooks)
    for (const step of [
      { status: 'delayed' as const, reason: 'Recipient MX greylisting', eventRef: 'svix_1' },
      { status: 'bounced' as const, reason: '550 5.1.1 Mailbox full', eventRef: 'svix_2' },
      { status: 'delivered' as const, reason: null, eventRef: 'svix_3' },
    ]) {
      const rep = await reportLocalInvoiceDeliveryStatus({
        knex: db,
        tenant,
        providerMessageId: 're_local_single_1',
        status: step.status,
        reason: step.reason,
        eventRef: step.eventRef,
      });
      expect(rep.updated).toBe(true);
      await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });

      const remoteState = (
        await stateView<Array<DeliveryRecord & { connection_id: string }>>('deliveries')
      ).find((d) => d.send_reference === singleDeliveryRow.send_reference);
      expect(remoteState?.status).toBe(step.status);
    }

    const finalRemotePr = (
      await stateView<Array<PaymentRequest & { connection_id: string }>>('payment-requests')
    ).find((r) => r.request_id === singleDel.remote_request_id);
    expect(finalRemotePr?.delivery_status.original).toBe('delivered');

    // 1c. Intentional local resend (`isResend: true`) DOES send a fresh email, allocates a new
    // send_reference, increments resend_count to 1, and preserves owner 'psa'.
    testRuntime.sendEmailBehavior.mockResolvedValueOnce({
      success: true,
      queued: false,
      providerMessageId: 're_local_single_resend_2',
    });
    const localResendRes: any = await sendInvoiceEmailAction([single.invoiceId], undefined, undefined, {
      isResend: true,
    });
    expect(localResendRes.successCount).toBe(1);
    expect(localResendRes.results[0]).toMatchObject({
      success: true,
      deliveryOwner: 'psa',
      deliveryStatus: 'sent',
    });
    expect(localResendRes.results[0].sendReference).toBeTruthy();
    expect(localResendRes.results[0].sendReference).not.toBe(singleDeliveryRow.send_reference);
    expect(testRuntime.sentEmails).toHaveLength(2);

    const singleAfterResend = await db('algapay_delivery_records')
      .where({ tenant, delegation_id: singleDel.delegation_id, communication_key: 'original' })
      .first();
    expect(singleAfterResend).toMatchObject({
      owner: 'psa',
      send_reference: localResendRes.results[0].sendReference,
      provider_message_id: 're_local_single_resend_2',
      resend_count: 1,
      status: 'sent',
    });

    // 2. Batch send via InvoiceEmailHandler respects recipient locale ('de') AND prefers local sender
    testRuntime.sendEmailBehavior.mockResolvedValueOnce({
      success: true,
      queued: false,
      providerMessageId: 're_local_batch_1',
    });
    await InvoiceEmailHandler.handle(
      'pg-batch-1',
      buildJobData(tenant, userId, [batch.invoiceId]),
    );
    expect(testRuntime.sentEmails).toHaveLength(3);
    expect(testRuntime.sentEmails[2].templateProcessor.html).toContain('543,21');
    expect(testRuntime.sentEmails[2].templateProcessor.html).toContain(batchDel.hosted_url);
    expect(await isInvoiceDocumentClientVisible(tenant, batch.invoiceId)).toBe(true);

    const batchRow1 = await db('algapay_delivery_records')
      .where({ tenant, delegation_id: batchDel.delegation_id, communication_key: 'original' })
      .first();
    expect(batchRow1).toMatchObject({ owner: 'psa', status: 'sent', resend_count: 0 });

    // Batch intentional resend (`isResend: true`) allocates fresh send_reference and sends once
    testRuntime.sendEmailBehavior.mockResolvedValueOnce({
      success: true,
      queued: false,
      providerMessageId: 're_local_batch_resend_2',
    });
    await InvoiceEmailHandler.handle(
      'pg-batch-resend-2',
      buildJobData(tenant, userId, [batch.invoiceId], { isResend: true }),
    );
    expect(testRuntime.sentEmails).toHaveLength(4);
    const batchRow2 = await db('algapay_delivery_records')
      .where({ tenant, delegation_id: batchDel.delegation_id, communication_key: 'original' })
      .first();
    expect(batchRow2).toMatchObject({
      owner: 'psa',
      status: 'sent',
      resend_count: 1,
      provider_message_id: 're_local_batch_resend_2',
    });
    expect(batchRow2.send_reference).not.toBe(batchRow1.send_reference);

    // 3. Queued/rate-limited local send does NOT publish documents and reports `delayed` to AlgaPay
    const queuedInv = await seedDraftInvoice(tenant, {
      billingEmail: 'queued@kunde.example',
      totalAmount: 9900,
    });
    const queuedDel = await finalizeAndPublish(tenant, connectionId, queuedInv.invoiceId);
    testRuntime.sendEmailBehavior.mockResolvedValueOnce({
      success: true,
      queued: true,
      error: 'Rate limit exceeded',
    });
    const queuedRes: any = await sendInvoiceEmailAction([queuedInv.invoiceId]);
    expect(queuedRes.failureCount).toBe(1);
    expect(await isInvoiceDocumentClientVisible(tenant, queuedInv.invoiceId)).toBe(false);
    const queuedRow = await db('algapay_delivery_records')
      .where({ tenant, delegation_id: queuedDel.delegation_id, communication_key: 'original' })
      .first();
    expect(queuedRow).toMatchObject({
      owner: 'psa',
      status: 'delayed',
      delay_reason: 'local_rate_limited_queued',
    });
    expect(queuedRow.acknowledged_at).toBeNull();
  });

  it('S12 uses the verified remainder in direct and job reminders and preserves explicit paid receipts', async () => {
    const tenant = await createTenant(db, 'S12 delivery amounts');
    const userId = await seedTenantUser(tenant);
    testRuntime.tenant = tenant;
    testRuntime.userId = userId;
    await seedLocalSmtpSender(tenant);
    const { connectionId } = await connectTenant(tenant);
    const invoice = await seedDraftInvoice(tenant, { totalAmount: 15_000, billingEmail: 's12@example.test' });
    await seedCreditEligibleCharge(tenant, invoice.invoiceId, 15_000);
    const delegation = await finalizeAndPublish(tenant, connectionId, invoice.invoiceId);
    const engine = makeEngine();
    const payment = await recordExternalPayment(db, tenant, {
      invoiceId: invoice.invoiceId, provider: 'check', amount: 5_000,
    });
    expect(payment.success).toBe(true);
    await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });

    const sendBoth = async (kind: 'reminder' | 'receipt') => {
      await sendInvoiceEmailAction([invoice.invoiceId], undefined, undefined, {
        communicationKind: kind, isResend: true,
      });
      await InvoiceEmailHandler.handle(`s12-${kind}`, buildJobData(tenant, userId, [invoice.invoiceId], {
        communicationKind: kind, isResend: true,
      }));
    };
    testRuntime.failDelegationLookup = true;
    try {
      await sendInvoiceEmailAction([invoice.invoiceId], undefined, undefined, { communicationKind: 'reminder' });
      await InvoiceEmailHandler.handle('s12-query-failure', buildJobData(tenant, userId, [invoice.invoiceId], {
        communicationKind: 'reminder',
      })).catch(() => undefined);
      expect(testRuntime.sentEmails).toHaveLength(0);
    } finally {
      testRuntime.failDelegationLookup = false;
    }
    const assertRendered = async (amount: string) => {
      const before = testRuntime.sentEmails.length;
      await sendBoth('reminder');
      const reminders = testRuntime.sentEmails.slice(before);
      expect(reminders).toHaveLength(2);
      for (const send of reminders) expect(send.templateProcessor.html).toContain(amount);
    };
    await assertRendered('$100.00');

    await seedCredit(tenant, invoice.clientId, 15_000);
    const queuedBeforeCredit = buildJobData(tenant, userId, [invoice.invoiceId], {
      communicationKind: 'reminder', isResend: true,
    });
    const partialCredit = await applyCreditToInvoiceInternal(
      tenant, { user_id: userId } as any, invoice.clientId, invoice.invoiceId, 2_500,
    );
    expect(partialCredit.appliedAmount).toBe(2_500);
    const beforeJob = testRuntime.sentEmails.length;
    await InvoiceEmailHandler.handle('s12-queued-before-credit', queuedBeforeCredit);
    expect(testRuntime.sentEmails).toHaveLength(beforeJob);
    await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });
    await assertRendered('$75.00');

    await db('algapay_attempt_reservations').insert({
      tenant, reservation_id: randomUUID(), connection_id: connectionId,
      delegation_id: delegation.delegation_id, attempt_ref: 'att_s12_confirmed',
      revision: Number(delegation.revision) + 2, amount_minor: 7_500, currency_code: 'USD',
      status: 'confirmed', expires_at: new Date(Date.now() + 60_000),
    });
    const count = testRuntime.sentEmails.length;
    await sendBoth('reminder');
    expect(testRuntime.sentEmails).toHaveLength(count);
    await db('algapay_attempt_reservations').where({ tenant, attempt_ref: 'att_s12_confirmed' })
      .update({ status: 'released' });

    const reversed = await reverseExternalPayment(db, tenant, {
      invoiceId: invoice.invoiceId, amount: 5_000, provider: 'check', reversedPaymentRowId: payment.paymentId,
    });
    expect(reversed.success).toBe(true);
    await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });
    await assertRendered('$125.00');

    await applyCreditToInvoiceInternal(tenant, { user_id: userId } as any, invoice.clientId, invoice.invoiceId, 12_500);
    await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });
    const settledCount = testRuntime.sentEmails.length;
    await sendBoth('reminder');
    expect(testRuntime.sentEmails).toHaveLength(settledCount);
    await sendBoth('receipt');
    const receipts = testRuntime.sentEmails.slice(settledCount);
    expect(receipts).toHaveLength(2);
    expect(receipts[0].templateProcessor.html).toMatch(/Amount Paid<\/td>\s*<td[^>]*>\s*<span[^>]*>\$0\.00/);
    expect(receipts[0].templateProcessor.html).toContain('Credits applied to this invoice: $150.00');
    for (const receipt of receipts) {
      expect(receipt.templateProcessor.html).not.toMatch(/Pay (?:invoice|now)/i);
      expect(receipt.templateProcessor.html).not.toContain(delegation.hosted_url);
    }

    const cash = await seedDraftInvoice(tenant, { totalAmount: 15_000, billingEmail: 's12-cash@example.test' });
    await finalizeAndPublish(tenant, connectionId, cash.invoiceId);
    expect((await recordExternalPayment(db, tenant, {
      invoiceId: cash.invoiceId, provider: 'check', amount: 15_000,
    })).success).toBe(true);
    await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });
    await sendInvoiceEmailAction([cash.invoiceId], undefined, undefined, { communicationKind: 'receipt' });
    await InvoiceEmailHandler.handle('s12-cash-receipt', buildJobData(tenant, userId, [cash.invoiceId], {
      communicationKind: 'receipt', isResend: true,
    }));
    expect(testRuntime.sentEmails).toHaveLength(settledCount + 4);
    const [directCash, queuedCash] = testRuntime.sentEmails.slice(-2);
    expect(directCash.templateProcessor.html).toMatch(/Amount Paid<\/td>\s*<td[^>]*>\s*<span[^>]*>\$150\.00/);
    expect(directCash.templateProcessor.html).not.toContain('Credits applied to this invoice');
    for (const receipt of [directCash, queuedCash]) {
      expect(receipt.templateProcessor.html).not.toMatch(/Pay (?:invoice|now)/i);
    }

    const mixed = await seedDraftInvoice(tenant, { totalAmount: 15_000, billingEmail: 's12-mixed@example.test' });
    await seedCreditEligibleCharge(tenant, mixed.invoiceId, 15_000);
    await finalizeAndPublish(tenant, connectionId, mixed.invoiceId);
    await seedCredit(tenant, mixed.clientId, 10_000);
    expect((await applyCreditToInvoiceInternal(
      tenant, { user_id: userId } as any, mixed.clientId, mixed.invoiceId, 10_000,
    )).appliedAmount).toBe(10_000);
    await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });
    expect((await recordExternalPayment(db, tenant, {
      invoiceId: mixed.invoiceId, provider: 'check', amount: 5_000,
    })).success).toBe(true);
    await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });
    const result = await sendInvoiceEmailAction([mixed.invoiceId], undefined, undefined, { communicationKind: 'receipt' });
    expect(result).toMatchObject({ successCount: 1 });
    const mixedHtml = testRuntime.sentEmails.at(-1)?.templateProcessor.html;
    expect(mixedHtml).toMatch(/Amount Paid<\/td>\s*<td[^>]*>\s*<span[^>]*>\$50\.00/);
    expect(mixedHtml).toContain('Credits applied to this invoice: $100.00');
    expect(mixedHtml).not.toMatch(/Pay (?:invoice|now)|\$150\.00/i);
  }, 60_000); // Exceeds the 20s default late in this suite's shared database.

  it.each([
    { invoice_type: 'prepayment', is_prepayment: false },
    { invoice_type: 'standard', is_prepayment: true },
  ])('S12 renders reminders and a zero-cash receipt for prepayment %j', async (representation) => {
    const tenant = await createTenant(db, 'S12 prepayment reminder and receipt');
    const userId = await seedTenantUser(tenant);
    testRuntime.tenant = tenant;
    testRuntime.userId = userId;
    await seedLocalSmtpSender(tenant);
    const { connectionId } = await connectTenant(tenant);
    const invoice = await seedDraftInvoice(tenant, { totalAmount: 15_000, billingEmail: 'prepay@example.test' });
    await seedCreditEligibleCharge(tenant, invoice.invoiceId, 15_000);
    const delegation = await finalizeAndPublish(tenant, connectionId, invoice.invoiceId);
    expect(delegation).toMatchObject({ state: 'open' });
    await db('invoices').where({ tenant, invoice_id: invoice.invoiceId }).update(representation);
    await seedCredit(tenant, invoice.clientId, 15_000);
    const sendReminders = async () => {
      await sendInvoiceEmailAction([invoice.invoiceId], undefined, undefined, { communicationKind: 'reminder', isResend: true });
      await InvoiceEmailHandler.handle('s12-prepayment', buildJobData(tenant, userId, [invoice.invoiceId], {
        communicationKind: 'reminder', isResend: true,
      }));
    };
    const applyCredit = (amount: number) => applyCreditToInvoiceInternal(
      tenant, { user_id: userId } as any, invoice.clientId, invoice.invoiceId, amount,
    );

    expect((await applyCredit(5_000)).appliedAmount).toBe(5_000);
    await sendReminders();
    expect(testRuntime.sentEmails).toHaveLength(0);

    const engine = makeEngine();
    await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });
    const refreshed = await db('algapay_invoice_delegations')
      .where({ tenant, delegation_id: delegation.delegation_id }).first();
    expect(Number(refreshed.effective_amount_minor)).toBe(10_000);
    await sendReminders();
    expect(testRuntime.sentEmails).toHaveLength(2);
    for (const { templateProcessor } of testRuntime.sentEmails) {
      expect(templateProcessor.html).toContain('$100.00');
      expect(templateProcessor.html).not.toContain('$150.00');
      expect(templateProcessor.html).toContain(refreshed.hosted_url);
    }

    expect((await applyCredit(10_000)).appliedAmount).toBe(10_000);
    await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });
    expect(await runWithTenant(tenant, () => getInvoicePaymentLinkAction(invoice.invoiceId))).toMatchObject({ reason: 'invoice-paid' });
    await sendReminders();
    expect(testRuntime.sentEmails).toHaveLength(2);
    expect(await sendInvoiceEmailAction([invoice.invoiceId], undefined, undefined, {
      communicationKind: 'receipt', isResend: true,
    })).toMatchObject({ successCount: 1 });
    const receipt = testRuntime.sentEmails.at(-1)?.templateProcessor.html;
    expect(receipt).toMatch(/Amount Paid<\/td>\s*<td[^>]*>\s*<span[^>]*>\$0\.00/);
    expect(receipt).toContain('Credits applied to this invoice: $150.00');
    expect(receipt).not.toMatch(/Pay (?:invoice|now)|sandbox\.pay\.algapay/i);
  });

  it('T023 refuses checkout on an unreadable owner, then recovers for both providers', async () => {
    const tenant = await createTenant(db, 'S12 checkout ownership');
    testRuntime.tenant = tenant;
    testRuntime.userId = await seedTenantUser(tenant);
    testRuntime.directProviderConfigured = true;
    const { connectionId } = await connectTenant(tenant);
    const direct = await seedDraftInvoice(tenant, {
      totalAmount: 15_000, billingEmail: 'direct@example.test', algapayPreferences: { enabled: false },
    });
    await finalizeInvoiceWithKnex(direct.invoiceId, db, tenant, null, { internalValidation: true });
    const delegated = await seedDraftInvoice(tenant, { totalAmount: 15_000, billingEmail: 'delegated@example.test' });
    const request = await finalizeAndPublish(tenant, connectionId, delegated.invoiceId);
    const followLink = (invoiceId: string) => resolvePayLink(
      issuePaymentLinkToken({ tenantId: tenant, invoiceId, lifetimeHours: 1 }, new Date()).token,
    );
    const copyLink = (invoiceId: string) => runWithTenant(tenant, () => getInvoicePaymentLinkAction(invoiceId));
    const commands = () => db('algapay_command_outbox').where({ tenant }).orderBy('command_id');
    const before = await commands();

    testRuntime.failCollectionOwnershipLookup = true;
    for (const { invoiceId } of [direct, delegated]) {
      expect(await followLink(invoiceId)).toMatchObject({ kind: 'fallback', reason: 'unavailable' });
      expect(await copyLink(invoiceId)).toMatchObject({ reason: 'link-unavailable' });
    }
    expect(testRuntime.directCheckout).not.toHaveBeenCalled();
    expect(await commands()).toEqual(before);
    expect(await db('algapay_attempt_reservations').where({ tenant })).toHaveLength(0);
    const remoteRequests = await stateView<PaymentRequest[]>('payment-requests');
    expect(remoteRequests.find((row) => row.request_id === request.remote_request_id))
      .toMatchObject({ active_attempt_id: null });

    featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
    expect(await followLink(direct.invoiceId)).toMatchObject({ kind: 'fallback', reason: 'unavailable' });
    expect(testRuntime.directCheckout).not.toHaveBeenCalled();
    testRuntime.failCollectionOwnershipLookup = false;
    expect(await followLink(direct.invoiceId))
      .toEqual({ kind: 'redirect', url: 'https://checkout.example.test/session' });
    expect(testRuntime.directCheckout).toHaveBeenCalledOnce();

    featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, true);
    expect(await followLink(direct.invoiceId))
      .toEqual({ kind: 'redirect', url: 'https://checkout.example.test/session' });

    const reservationId = randomUUID();
    await db('algapay_attempt_reservations').insert({
      tenant, reservation_id: reservationId, connection_id: connectionId,
      delegation_id: request.delegation_id, attempt_ref: 'att_s12_ownership_recovery',
      revision: request.revision, amount_minor: 15_000, currency_code: 'USD',
      status: 'reserved', expires_at: new Date(Date.now() + 60_000),
    });
    expect(await followLink(delegated.invoiceId)).toMatchObject({ kind: 'fallback', reason: 'unavailable' });
    expect(await copyLink(delegated.invoiceId)).toMatchObject({ reason: 'algapay-payment-pending' });

    await db('algapay_attempt_reservations').where({ tenant, reservation_id: reservationId })
      .update({ status: 'released' });
    expect(await followLink(delegated.invoiceId)).toEqual({ kind: 'redirect', url: request.hosted_url });
    expect(await copyLink(delegated.invoiceId)).toEqual({ url: request.hosted_url });
    expect(testRuntime.directCheckout).toHaveBeenCalledTimes(2);
  });

  it('T023 blocks either direct ownership pin during a reservation or processing debit', async () => {
    // These tables are EE-only. Supply the checkout columns on the CE test schema.
    // Earlier credit-recovery cases leave the migrated EE tables behind.
    await db.raw('DROP TABLE IF EXISTS invoice_autopay_attempts, invoice_payment_links, billing_profile_autopay CASCADE');
    const createdAttempts = !(await db.schema.hasTable('invoice_autopay_attempts'));
    const createdLinks = !(await db.schema.hasTable('invoice_payment_links'));
    const createdMandates = !(await db.schema.hasTable('billing_profile_autopay'));
    if (createdAttempts) {
      await db.schema.createTable('invoice_autopay_attempts', (table) => {
        for (const column of ['tenant', 'invoice_id', 'attempt_id']) table.uuid(column);
        table.text('status');
      });
    }
    if (createdLinks) {
      await db.schema.createTable('invoice_payment_links', (table) => {
        for (const column of ['tenant', 'invoice_id', 'link_id']) table.uuid(column);
        for (const column of ['status', 'provider_type', 'external_link_id', 'url']) table.text(column);
        table.jsonb('metadata');
        table.jsonb('credit_recovery_checkout');
        table.integer('amount');
      });
    }
    if (createdMandates) {
      await db.schema.createTable('billing_profile_autopay', (table) => {
        for (const column of ['tenant', 'client_id', 'billing_profile_id']) table.uuid(column);
        table.boolean('is_enabled');
      });
    }

    try {
      const tenant = await createTenant(db, 'S12 competing checkout');
      testRuntime.tenant = tenant;
      testRuntime.userId = await seedTenantUser(tenant);
      testRuntime.directProviderConfigured = true;
      await seedLocalSmtpSender(tenant);
      const { connectionId } = await connectTenant(tenant);

      for (const pin of ['active link', 'enabled mandate']) {
        const invoice = await seedDraftInvoice(tenant, { totalAmount: 15_000, billingEmail: 'pinned@example.test' });
        const profileId = pin === 'enabled mandate' ? randomUUID() : null;
        if (profileId) {
          await db('client_billing_profiles').insert({
            tenant, client_id: invoice.clientId, billing_profile_id: profileId, name: 'Checkout profile', is_default: true,
          });
          await db('invoices').where({ tenant, invoice_id: invoice.invoiceId }).update({ billing_profile_id: profileId });
        }
        // Exercise both ownership pins on a delegation without a prior S11 credit decision.
        const request = await finalizeAndPublish(tenant, connectionId, invoice.invoiceId, true);
        if (profileId) {
          await db('billing_profile_autopay').insert({
            tenant, client_id: invoice.clientId, billing_profile_id: profileId, is_enabled: true,
          });
        } else {
          await db('invoice_payment_links').insert({
            tenant, invoice_id: invoice.invoiceId, link_id: randomUUID(), status: 'active',
            provider_type: 'stripe', external_link_id: randomUUID(),
            url: 'https://checkout.example.test/session', amount: 15_000,
          });
        }
        const token = issuePaymentLinkToken({ tenantId: tenant, invoiceId: invoice.invoiceId, lifetimeHours: 1 }, new Date()).token;
        const copyLink = () => runWithTenant(tenant, () => getInvoicePaymentLinkAction(invoice.invoiceId));
        const delegation = db('algapay_invoice_delegations').where({ tenant, delegation_id: request.delegation_id });
        const expectCheckoutBlocked = async () => {
          expect(await resolvePayLink(token)).toMatchObject({ kind: 'fallback', reason: 'unavailable' });
          expect(await copyLink()).toMatchObject({ reason: 'link-unavailable' });
          expect(await runWithTenant(tenant, () => retryAlgaPayInvoicePaymentLinkAction(invoice.invoiceId)))
            .toMatchObject({ reason: 'link-unavailable' });
          expect(testRuntime.directCheckout).not.toHaveBeenCalled();
        };
        const reservationId = randomUUID();
        const reservation = db('algapay_attempt_reservations').where({ tenant, reservation_id: reservationId });
        testRuntime.directCheckout.mockClear();
        await delegation.clone().update({ effective_amount_minor: 10_000 });
        await expectCheckoutBlocked();
        await delegation.clone().update({
          effective_amount_minor: 15_000,
          coordination_state: { pending_action: 'amend_pending' },
        });
        await expectCheckoutBlocked();
        await delegation.clone().update({ coordination_state: request.coordination_state });
        await db('algapay_attempt_reservations').insert({
          tenant, reservation_id: reservationId, connection_id: connectionId,
          delegation_id: request.delegation_id, attempt_ref: reservationId,
          revision: request.revision, amount_minor: 15_000, currency_code: 'USD',
          status: 'reserved', expires_at: new Date(Date.now() + 60_000),
        });
        for (const status of ['reserved', 'confirmed']) {
          await reservation.clone().update({ status });
          await expectCheckoutBlocked();
          expect(await resolveInvoiceCollectionOwner({
            tenantId: tenant, invoiceId: invoice.invoiceId, knex: db, purpose: 'autopay',
            failClosedOnDirectLookupError: true, directAutopay: {},
          })).toMatchObject({ owner: 'none', reason: 'algapay-collection-conflict' });
        }
        expect(testRuntime.directCheckout).not.toHaveBeenCalled();

        featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
        expect(await resolvePayLink(token)).toMatchObject({ kind: 'fallback', reason: 'unavailable' });
        expect(await copyLink()).toMatchObject({ reason: 'link-unavailable' });
        expect(testRuntime.directCheckout).not.toHaveBeenCalled();
        featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, true);
        testRuntime.directCheckout.mockClear();

        await reservation.clone().update({ status: 'released' });
        expect(await resolvePayLink(token)).toEqual({ kind: 'redirect', url: 'https://checkout.example.test/session' });
        expect(testRuntime.directCheckout).toHaveBeenCalledOnce();

        const directAttempt = { tenant, invoice_id: invoice.invoiceId, attempt_id: randomUUID() };
        await db('invoice_autopay_attempts').insert({ ...directAttempt, status: 'processing' });
        testRuntime.directCheckout.mockClear();
        await expectCheckoutBlocked();
        expect(await getAlgaPayPortalInvoiceContexts({
          knex: db, tenant, clientId: invoice.clientId,
          invoiceIds: [invoice.invoiceId], permittedProfileIds: null,
        })).toMatchObject({ [invoice.invoiceId]: { canPay: false } });

        const beforeSend = testRuntime.sentEmails.length;
        const sendOptions = { communicationKind: 'reminder', isResend: true } as const;
        const send = () => sendInvoiceEmailAction([invoice.invoiceId], undefined, undefined, sendOptions);
        const job = () => InvoiceEmailHandler.handle(
          's12-processing-direct', buildJobData(tenant, testRuntime.userId, [invoice.invoiceId], sendOptions),
        );
        await send();
        await job();
        expect(testRuntime.sentEmails).toHaveLength(beforeSend);

        await db('invoice_autopay_attempts').where(directAttempt).update({ status: 'failed' });
        expect(await resolvePayLink(token)).toMatchObject({ kind: 'redirect' });
        await send();
        await job();
        expect(testRuntime.sentEmails).toHaveLength(beforeSend + 2);

        if (pin === 'active link') {
          const directLink = db('invoice_payment_links').where({ tenant, invoice_id: invoice.invoiceId });
          const currentPaymentLink = await copyLink();
          expect(currentPaymentLink).toMatchObject({ url: expect.stringContaining('/pay/') });
          for (const status of ['creating', 'checkout_creating']) {
            await directLink.clone().update({ status });
            expect(await copyLink()).toMatchObject({ reason: 'link-unavailable' });
            expect(await resolveInvoiceCollectionOwner({
              tenantId: tenant, invoiceId: invoice.invoiceId, knex: db, purpose: 'autopay',
              failClosedOnDirectLookupError: true, directAutopay: {},
            })).toMatchObject({ owner: 'none', reason: 'algapay-collection-conflict' });
          }
          const { hasPendingDirectCheckout } = await import('@alga-psa/billing/services/directCollectionState');
          const payment = { tenant, invoice_id: invoice.invoiceId, payment_id: randomUUID() };
          await directLink.clone().update({
            status: 'completed', metadata: { expire_state: 'confirmed', payment_intent: 'pi_expected' },
          });
          await db('invoice_payments').insert({
            ...payment, payment_method: 'stripe', status: 'completed', amount: 5_000, reference_number: 'pi_unrelated',
          });
          expect(await hasPendingDirectCheckout(db, tenant, invoice.invoiceId)).toBe(true);
          await db('invoice_payments').where(payment).update({ reference_number: 'pi_expected' });
          expect(await hasPendingDirectCheckout(db, tenant, invoice.invoiceId)).toBe(false);
          await db('invoice_payments').where(payment).delete();
          await directLink.clone().update({ status: 'expire_pending' });
          const readEmailLink = async () => {
            const row = await db('invoices').where({ tenant, invoice_id: invoice.invoiceId }).first();
            return runWithTenant(tenant, () => getInvoiceEmailLinkContext(tenant, row, { knex: db }));
          };
          expect(await copyLink()).toMatchObject({ reason: 'link-unavailable' });
          expect((await readEmailLink()).paymentUrl).toBeUndefined();
          expect(await resolveInvoiceCollectionOwner({
            tenantId: tenant, invoiceId: invoice.invoiceId, knex: db, purpose: 'autopay',
            failClosedOnDirectLookupError: true, directAutopay: {},
          })).toMatchObject({ owner: 'none', reason: 'algapay-collection-conflict' });

          testRuntime.directCheckout.mockClear();
          testRuntime.directCheckout.mockRejectedValueOnce(new Error('Provider could not expire this session'));
          expect(await resolvePayLink(token)).toMatchObject({ kind: 'fallback', reason: 'unavailable' });
          expect(testRuntime.directCheckout).toHaveBeenCalledOnce();
          expect(await getAlgaPayPortalInvoiceContexts({
            knex: db, tenant, clientId: invoice.clientId,
            invoiceIds: [invoice.invoiceId], permittedProfileIds: null,
          })).toMatchObject({ [invoice.invoiceId]: { canPay: false } });

          featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
          expect(await resolvePayLink(token)).toMatchObject({ kind: 'fallback', reason: 'not_payable' });
          expect(testRuntime.directCheckout).toHaveBeenCalledOnce();
          featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, true);

          await directLink.clone().update({ status: 'expired' });
          expect((await recordExternalPayment(db, tenant, {
            invoiceId: invoice.invoiceId, provider: 'check', amount: 5_000,
          })).success).toBe(true);
          await makeEngine().dispatchOutbox(tenant, connectionId, { limit: 10 });
          const aligned = await db('algapay_invoice_delegations').where({ tenant, invoice_id: invoice.invoiceId }).first();
          expect(Number(aligned.effective_amount_minor)).toBe(10_000);
          expect(await resolvePayLink(token)).toEqual({ kind: 'redirect', url: aligned.hosted_url });
          expect(await copyLink()).toEqual({ url: aligned.hosted_url });
          expect((await readEmailLink()).paymentUrl).toBe(aligned.hosted_url);
          expect(testRuntime.directCheckout).toHaveBeenCalledOnce();
        }
      }

      const direct = await seedDraftInvoice(tenant, {
        totalAmount: 15_000, billingEmail: 'direct@example.test', algapayPreferences: { enabled: false },
      });
      await finalizeInvoiceWithKnex(direct.invoiceId, db, tenant, null, { internalValidation: true });
      expect(await db('algapay_invoice_delegations').where({ tenant, invoice_id: direct.invoiceId })).toHaveLength(0);
      const attempt = { tenant, invoice_id: direct.invoiceId, attempt_id: randomUUID() };
      await db('invoice_autopay_attempts').insert({ ...attempt, status: 'processing' });
      const token = issuePaymentLinkToken({ tenantId: tenant, invoiceId: direct.invoiceId, lifetimeHours: 1 }, new Date()).token;
      const sendOptions = { communicationKind: 'reminder', isResend: true } as const;
      const send = () => sendInvoiceEmailAction([direct.invoiceId], undefined, undefined, sendOptions);
      const job = () => InvoiceEmailHandler.handle(
        's12-nondelegated-processing', buildJobData(tenant, testRuntime.userId, [direct.invoiceId], sendOptions),
      );
      const readPortal = () => getAlgaPayPortalInvoiceContexts({
        knex: db, tenant, clientId: direct.clientId, invoiceIds: [direct.invoiceId], permittedProfileIds: null,
      });
      expect(await readPortal()).toMatchObject({ [direct.invoiceId]: { delegated: false, canPay: false } });
      expect(await resolvePayLink(token)).toMatchObject({ kind: 'fallback', reason: 'unavailable' });
      expect(await runWithTenant(tenant, () => getInvoicePaymentLinkAction(direct.invoiceId)))
        .toMatchObject({ reason: 'link-unavailable' });
      const beforeSend = testRuntime.sentEmails.length;
      await send();
      await job();
      expect(testRuntime.sentEmails).toHaveLength(beforeSend);

      featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
      expect(await resolvePayLink(token)).toMatchObject({ kind: 'fallback', reason: 'unavailable' });
      await send();
      await job();
      expect(testRuntime.sentEmails).toHaveLength(beforeSend + 2);

      featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, true);
      await db('invoice_autopay_attempts').where(attempt).update({ status: 'failed' });
      expect(await readPortal()).toMatchObject({ [direct.invoiceId]: { delegated: false, canPay: true } });
      expect(await resolvePayLink(token)).toMatchObject({ kind: 'redirect' });
      await send();
      await job();
      expect(testRuntime.sentEmails).toHaveLength(beforeSend + 4);
    } finally {
      if (createdAttempts) await db.schema.dropTable('invoice_autopay_attempts');
      if (createdLinks) await db.schema.dropTable('invoice_payment_links');
      if (createdMandates) await db.schema.dropTable('billing_profile_autopay');
    }
  });

  it.each([false, true])('S12 sends receipts for nondelegated cash-paid reminders with the flag enabled=%s', async (enabled) => {
    const tenant = await createTenant(db, 'S12 legacy cash receipt');
    const userId = await seedTenantUser(tenant);
    testRuntime.tenant = tenant;
    testRuntime.userId = userId;
    await seedLocalSmtpSender(tenant);
    await connectTenant(tenant);
    const invoice = await seedDraftInvoice(tenant, {
      totalAmount: 15_000, billingEmail: 'cash-paid@example.test', algapayPreferences: { enabled: false },
    });
    await finalizeInvoiceWithKnex(invoice.invoiceId, db, tenant, null, { internalValidation: true });
    expect(await db('algapay_invoice_delegations').where({ tenant, invoice_id: invoice.invoiceId })).toHaveLength(0);
    const readPortalContext = () => getAlgaPayPortalInvoiceContexts({
      knex: db, tenant, clientId: invoice.clientId, invoiceIds: [invoice.invoiceId], permittedProfileIds: null,
    });
    expect(await readPortalContext()).toMatchObject({ [invoice.invoiceId]: { delegated: false, canPay: true } });
    expect((await recordExternalPayment(db, tenant, {
      invoiceId: invoice.invoiceId, provider: 'check', amount: 15_000,
    })).success).toBe(true);
    expect(await readPortalContext()).toMatchObject({ [invoice.invoiceId]: { delegated: false, canPay: false } });
    featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, enabled);

    const direct = await sendInvoiceEmailAction([invoice.invoiceId], undefined, undefined, { communicationKind: 'reminder' });
    expect(direct).toMatchObject({ successCount: 1 });
    await InvoiceEmailHandler.handle('s12-cash-paid-reminder', buildJobData(tenant, userId, [invoice.invoiceId], {
      communicationKind: 'reminder',
    }));
    expect(testRuntime.sentEmails).toHaveLength(2);
    const [directEmail, jobEmail] = testRuntime.sentEmails.map(({ templateProcessor }) => templateProcessor);
    expect(directEmail.html).toContain('has been paid');
    expect(directEmail.html).toMatch(/Amount Paid<\/td>[\s\S]*?\$150\.00/);
    expect(jobEmail.html).toContain('is settled');
    expect(jobEmail.html).not.toContain('$150.00');
    for (const email of [directEmail, jobEmail]) {
      expect(email.subject).toMatch(/receipt/i);
      expect(email.html).not.toMatch(/Pay (?:invoice|now)|sandbox\.pay\.algapay/i);
    }
  });

  it('S12 delivers legacy queued email subjects and bodies for every kind after flag rollback', async () => {
    const tenant = await createTenant(db, 'S12 queued flag rollback');
    const userId = await seedTenantUser(tenant);
    testRuntime.tenant = tenant;
    testRuntime.userId = userId;
    await seedLocalSmtpSender(tenant);
    const invoice = await seedDraftInvoice(tenant, {
      totalAmount: 15_000, billingEmail: 'rollback@example.test', algapayPreferences: { enabled: false },
    });
    await finalizeInvoiceWithKnex(invoice.invoiceId, db, tenant, null, { internalValidation: true });
    expect((await recordExternalPayment(db, tenant, {
      invoiceId: invoice.invoiceId, provider: 'check', amount: 15_000,
    })).success).toBe(true);

    const kinds = ['reminder', 'receipt', 'original', 'revision', undefined] as const;
    const jobs = kinds.map((communicationKind) => buildJobData(tenant, userId, [invoice.invoiceId], {
      ...(communicationKind ? { communicationKind } : {}),
    }));
    featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
    for (const [index, job] of jobs.entries()) {
      await InvoiceEmailHandler.handle(`s12-rollback-${index}`, job);
    }
    expect(testRuntime.sentEmails).toHaveLength(kinds.length);
    for (const [index, kind] of kinds.entries()) {
      const { subject, html } = testRuntime.sentEmails[index].templateProcessor;
      if (kind === 'receipt' || kind === 'reminder') {
        expect(subject).toMatch(/^Receipt for invoice /);
        expect(html).toContain('is settled.');
      } else {
        expect(subject).toMatch(/^Invoice /);
        expect(html).toMatch(/Please find attached your invoice .* for \$150\.00/);
      }
      expect(html).not.toMatch(/Pay (?:invoice|now)|sandbox\.pay\.algapay/i);
    }
  });

  it('S12 suppresses reminders for invoices fully credited before publication even after the writer is fenced', async () => {
    const tenant = await createTenant(db, 'S12 credit before publication');
    const userId = await seedTenantUser(tenant);
    testRuntime.tenant = tenant;
    testRuntime.userId = userId;
    await seedLocalSmtpSender(tenant);
    const { connectionId } = await connectTenant(tenant, { card: true });

    const sendBoth = async (invoiceId: string, kind: 'reminder' | 'receipt') => {
      const direct = await sendInvoiceEmailAction([invoiceId], undefined, undefined, {
        communicationKind: kind, isResend: true,
      });
      await InvoiceEmailHandler.handle(`s12-prepublish-${kind}`, buildJobData(tenant, userId, [invoiceId], {
        communicationKind: kind, isResend: true,
      }));
      return direct;
    };
    const eligible = await seedDraftInvoice(tenant, { totalAmount: 15_000, billingEmail: 'credit@example.test' });
    await db('invoices').where({ tenant, invoice_id: eligible.invoiceId }).update({ credit_applied: 15_000 });
    await finalizeInvoiceWithKnex(eligible.invoiceId, db, tenant, null, {
      internalValidation: true, skipAutoApply: true,
    });
    expect(await db('invoices').where({ tenant, invoice_id: eligible.invoiceId }).first())
      .toMatchObject({ status: 'paid' });
    expect(await db('algapay_invoice_delegations').where({ tenant, invoice_id: eligible.invoiceId }))
      .toHaveLength(0);
    const connection = db('algapay_connections').where({ tenant, connection_id: connectionId });
    const { capabilities } = await connection.clone().first('capabilities');
    await connection.update({ capabilities: { ...capabilities, writer_fenced: true } });

    const reminder = await sendBoth(eligible.invoiceId, 'reminder');
    expect(testRuntime.sentEmails).toHaveLength(0);
    expect(reminder).toMatchObject({ failureCount: 1 });
    expect(await sendBoth(eligible.invoiceId, 'receipt')).toMatchObject({ successCount: 1 });
    expect(testRuntime.sentEmails).toHaveLength(2);
    for (const receipt of testRuntime.sentEmails) {
      expect(receipt.templateProcessor.subject).toMatch(/receipt/i);
      expect(receipt.templateProcessor.html).not.toMatch(/Pay (?:invoice|now)|sandbox\.pay\.algapay/i);
    }

    const offline = await seedDraftInvoice(tenant, { totalAmount: 15_000, billingEmail: 'offline@example.test' });
    await db('invoices').where({ tenant, invoice_id: offline.invoiceId })
      .update({ credit_applied: 15_000, payment_method: 'check' });
    await finalizeInvoiceWithKnex(offline.invoiceId, db, tenant, null, {
      internalValidation: true, skipAutoApply: true,
    });
    expect(await db('invoices').where({ tenant, invoice_id: offline.invoiceId }).first())
      .toMatchObject({ status: 'sent' });
    expect(await sendBoth(offline.invoiceId, 'reminder')).toMatchObject({ successCount: 1 });
    expect(testRuntime.sentEmails).toHaveLength(4);
  });

  it('T003 authorized remote AlgaPay delivery when local sender absent, disabled PDF sharing refusal, and explicit nonpayment mode', async () => {
    const tenant = await createTenant(db, `T003 Remote ${randomUUID().slice(0, 6)}`);
    const userId = await seedTenantUser(tenant);
    testRuntime.tenant = tenant;
    testRuntime.userId = userId;

    // Deliberately NO local sender configured for this tenant!
    const { connectionId, remoteConnectionId } = await connectTenant(tenant, {
      ach_debit: true,
      card: true,
      delegated_delivery: true,
      pdf_transfer: true,
    });

    testRuntime.recipientLocaleByEmail.set('facturation@client.example', 'fr');

    // 1. Disabled PDF sharing (`share_pdf: false`) -> surfaces `pdf_transfer_prohibited` cleanly BEFORE dispatch
    const noPdfInv = await seedDraftInvoice(tenant, {
      billingEmail: 'facturation@client.example',
      totalAmount: 15000,
      algapayPreferences: { share_contact: true, share_pdf: false },
    });
    await finalizeAndPublish(tenant, connectionId, noPdfInv.invoiceId);

    const noPdfRes: any = await sendInvoiceEmailAction([noPdfInv.invoiceId]);
    expect(noPdfRes.successCount).toBe(0);
    expect(noPdfRes.results[0]).toMatchObject({
      success: false,
      ok: false,
      reason: 'pdf_transfer_prohibited',
    });
    expect(testRuntime.pdfGeneratedFor).not.toContain(noPdfInv.invoiceId);
    expect(testRuntime.sentEmails).toHaveLength(0);
    expect(await isInvoiceDocumentClientVisible(tenant, noPdfInv.invoiceId)).toBe(false);

    // 2. Authorized delegated delivery (`share_contact: true, share_pdf: true`) with no local sender -> routes to AlgaPay
    const delegatedInv = await seedDraftInvoice(tenant, {
      billingEmail: 'facturation@client.example',
      totalAmount: 22000,
      algapayPreferences: { share_contact: true, share_pdf: true },
    });
    const delegatedDel = await finalizeAndPublish(tenant, connectionId, delegatedInv.invoiceId);

    const delRes: any = await sendInvoiceEmailAction([delegatedInv.invoiceId]);
    expect(delRes.successCount).toBe(1);
    expect(delRes.results[0]).toMatchObject({
      success: true,
      deliveryOwner: 'algapay',
      deliveryStatus: 'sent',
      recipientEmail: 'facturation@client.example',
    });
    expect(testRuntime.sentEmails).toHaveLength(0);
    expect(await isInvoiceDocumentClientVisible(tenant, delegatedInv.invoiceId)).toBe(true);

    const remoteDeliveries = (
      await stateView<Array<DeliveryRecord & { connection_id: string }>>('deliveries')
    ).filter((d) => d.connection_id === remoteConnectionId && d.request_id === delegatedDel.remote_request_id);
    expect(remoteDeliveries).toHaveLength(1);
    expect(remoteDeliveries[0]).toMatchObject({ owner: 'algapay', status: 'sent' });

    // 3. Explicit nonpayment mode (once local sender configured) omits paymentUrl while preserving portalUrl & PDF
    await seedLocalSmtpSender(tenant);
    const nonpayInv = await seedDraftInvoice(tenant, {
      billingEmail: 'nonpay@client.example',
      totalAmount: 18000,
    });
    const nonpayDel = await finalizeAndPublish(tenant, connectionId, nonpayInv.invoiceId);

    const nonpayRes: any = await sendInvoiceEmailAction(
      [nonpayInv.invoiceId],
      undefined,
      undefined,
      { deliveryMode: 'nonpayment' },
    );
    expect(nonpayRes.successCount).toBe(1);
    expect(testRuntime.sentEmails).toHaveLength(1);
    expect(testRuntime.sentEmails[0].html).not.toContain(nonpayDel.hosted_url);
    expect(testRuntime.sentEmails[0].html).toContain('/client-portal/billing');
    expect(testRuntime.sentEmails[0].attachments).toHaveLength(1);
    expect(await isInvoiceDocumentClientVisible(tenant, nonpayInv.invoiceId)).toBe(true);
  });

  it('T003 lost remote acknowledgement recovery (zero duplicates), retry vs explicit resend, owner pinning, and inbound bounce/delay events', async () => {
    const tenant = await createTenant(db, `T003 Fault ${randomUUID().slice(0, 6)}`);
    const userId = await seedTenantUser(tenant);
    testRuntime.tenant = tenant;
    testRuntime.userId = userId;

    // No local sender -> automatic selects delegated AlgaPay delivery
    const { connectionId, remoteConnectionId } = await connectTenant(tenant, {
      ach_debit: true,
      card: true,
      delegated_delivery: true,
      pdf_transfer: true,
    });

    const inv = await seedDraftInvoice(tenant, {
      billingEmail: 'ap-fault@client.example',
      totalAmount: 31000,
      algapayPreferences: { share_contact: true, share_pdf: true },
    });
    const del = await finalizeAndPublish(tenant, connectionId, inv.invoiceId);

    // Arm lost-response (`destroy`) on POST /payment-requests/:id/deliveries
    await control('algapay/faults/lost-response/arm', {
      operation: 'POST /payment-requests/:id/deliveries',
      mode: 'destroy',
      remaining: 1,
    });

    // Send via InvoiceEmailHandler (batch path) -> POST commits then TCP drops ->
    // handler immediately probes GET /deliveries/{send_reference}, adopts committed delivery,
    // publishes documents, and NEVER issues a duplicate POST or falls back to local mail!
    await InvoiceEmailHandler.handle(
      'pg-fault-1',
      buildJobData(tenant, userId, [inv.invoiceId]),
    );

    expect(testRuntime.sentEmails).toHaveLength(0);
    expect(await isInvoiceDocumentClientVisible(tenant, inv.invoiceId)).toBe(true);

    const remoteAfterFault = (
      await stateView<Array<DeliveryRecord & { connection_id: string }>>('deliveries')
    ).filter((d) => d.connection_id === remoteConnectionId && d.request_id === del.remote_request_id);
    expect(remoteAfterFault).toHaveLength(1);
    const firstSendRef = remoteAfterFault[0].send_reference;

    const localRow1 = await db('algapay_delivery_records')
      .where({ tenant, delegation_id: del.delegation_id, communication_key: 'original' })
      .first();
    expect(localRow1).toMatchObject({
      owner: 'algapay',
      send_reference: firstSendRef,
      resend_count: 0,
      status: 'sent',
    });
    expect(localRow1.acknowledged_at).toBeTruthy();

    // Retry (isResend omitted/false) -> idempotent no-op, same send_reference, resend_count stays 0, ZERO duplicate deliveries
    const retryRes: any = await sendInvoiceEmailAction([inv.invoiceId]);
    expect(retryRes.successCount).toBe(1);
    expect(retryRes.results[0].sendReference).toBe(firstSendRef);
    const remoteAfterRetry = (
      await stateView<Array<DeliveryRecord & { connection_id: string }>>('deliveries')
    ).filter((d) => d.connection_id === remoteConnectionId && d.request_id === del.remote_request_id);
    expect(remoteAfterRetry).toHaveLength(1);

    // Explicit resend (`isResend: true`) -> allocates fresh send_reference, increments resend_count to 1, preserves owner 'algapay'
    const resendRes: any = await sendInvoiceEmailAction([inv.invoiceId], undefined, undefined, {
      isResend: true,
    });
    expect(resendRes.successCount).toBe(1);
    const secondSendRef = resendRes.results[0].sendReference;
    expect(secondSendRef).toBeTruthy();
    expect(secondSendRef).not.toBe(firstSendRef);

    const localRow2 = await db('algapay_delivery_records')
      .where({ tenant, delegation_id: del.delegation_id, communication_key: 'original' })
      .first();
    expect(localRow2).toMatchObject({
      owner: 'algapay',
      send_reference: secondSendRef,
      resend_count: 1,
      status: 'sent',
    });

    const remoteAfterResend = (
      await stateView<Array<DeliveryRecord & { connection_id: string }>>('deliveries')
    ).filter((d) => d.connection_id === remoteConnectionId && d.request_id === del.remote_request_id);
    expect(remoteAfterResend).toHaveLength(2);

    // Attempting to switch owner to local ('psa') on the same communication is rejected cleanly
    await seedLocalSmtpSender(tenant);
    const switchRes: any = await sendInvoiceEmailAction([inv.invoiceId], undefined, undefined, {
      deliveryMode: 'local',
      isResend: true,
    });
    expect(switchRes.successCount).toBe(0);
    expect(switchRes.results[0]).toMatchObject({
      success: false,
      ok: false,
      reason: 'communication_owner_conflict',
    });

    // Inbound delay and bounce events from simulator reconcile into PostgreSQL via AlgaPaySyncEngine
    await control('algapay/actions/emit-delivery-feedback', {
      connectionId: remoteConnectionId,
      sendReference: secondSendRef,
      status: 'delayed',
      reason: 'Recipient MX temporary deferral',
    });
    const engine = makeEngine();
    await engine.pollEvents(tenant, connectionId);

    const afterDelay = await db('algapay_delivery_records')
      .where({ tenant, delegation_id: del.delegation_id, communication_key: 'original' })
      .first();
    expect(afterDelay).toMatchObject({
      status: 'delayed',
      delay_reason: 'Recipient MX temporary deferral',
    });

    await control('algapay/actions/emit-delivery-feedback', {
      connectionId: remoteConnectionId,
      sendReference: secondSendRef,
      status: 'bounced',
      reason: '550 5.1.1 Mailbox unavailable',
    });
    await engine.pollEvents(tenant, connectionId);

    const afterBounce = await db('algapay_delivery_records')
      .where({ tenant, delegation_id: del.delegation_id, communication_key: 'original' })
      .first();
    expect(afterBounce).toMatchObject({
      status: 'bounced',
      bounce_reason: '550 5.1.1 Mailbox unavailable',
    });
  });

  it('T003 feature flag OFF preserves exact pre-S8 send path and additive CE migration runs down/up idempotently', async () => {
    const tenant = await createTenant(db, `T003 FlagOff ${randomUUID().slice(0, 6)}`);
    const userId = await seedTenantUser(tenant);
    testRuntime.tenant = tenant;
    testRuntime.userId = userId;

    const { connectionId, remoteConnectionId } = await connectTenant(tenant, {
      ach_debit: true,
      card: true,
      delegated_delivery: true,
      pdf_transfer: true,
    });

    // Finalize & publish while flag ON so a delegation exists, then turn flag OFF
    const inv = await seedDraftInvoice(tenant, {
      billingEmail: 'flagoff@client.example',
      totalAmount: 14000,
      algapayPreferences: { share_contact: true, share_pdf: true },
    });
    await finalizeAndPublish(tenant, connectionId, inv.invoiceId);

    featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);

    // Even with NO local SMTP settings configured, flag OFF executes pre-S8 local TenantEmailService path
    const res: any = await sendInvoiceEmailAction([inv.invoiceId]);
    expect(res.successCount).toBe(1);
    expect(testRuntime.sentEmails).toHaveLength(1);
    expect(await isInvoiceDocumentClientVisible(tenant, inv.invoiceId)).toBe(true);

    // Zero algapay_delivery_records rows written and zero simulator deliveries created
    expect(await db('algapay_delivery_records').where({ tenant })).toHaveLength(0);
    const remoteDeliveries = (
      await stateView<Array<DeliveryRecord & { connection_id: string }>>('deliveries')
    ).filter((d) => d.connection_id === remoteConnectionId);
    expect(remoteDeliveries).toHaveLength(0);

    // Verify additive CE migration runs cleanly down and idempotently up
    const migration = await import(
      '../../../migrations/20261214140000_add_algapay_delivery_metadata_columns.cjs'
    );
    await migration.down(db);
    expect(await db.schema.hasColumn('algapay_delivery_records', 'remote_delivery_id')).toBe(false);
    expect(await db.schema.hasColumn('algapay_delivery_records', 'provider_message_id')).toBe(false);
    expect(await db.schema.hasColumn('algapay_delivery_records', 'bounce_reason')).toBe(false);
    expect(await db.schema.hasColumn('algapay_delivery_records', 'delay_reason')).toBe(false);

    await migration.up(db);
    await migration.up(db); // idempotent re-run
    expect(await db.schema.hasColumn('algapay_delivery_records', 'remote_delivery_id')).toBe(true);
    expect(await db.schema.hasColumn('algapay_delivery_records', 'provider_message_id')).toBe(true);
    expect(await db.schema.hasColumn('algapay_delivery_records', 'bounce_reason')).toBe(true);
    expect(await db.schema.hasColumn('algapay_delivery_records', 'delay_reason')).toBe(true);
  });
});
