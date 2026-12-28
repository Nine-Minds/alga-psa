import { randomUUID } from 'node:crypto';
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
import { destroyTenantConnection, runWithTenant, type AlgapayPreferencesJson } from '@alga-psa/db';

const testRuntime = vi.hoisted(() => ({
  tenant: '',
  userId: '',
  db: null as Knex | null,
  failDelegationLookup: false,
  failCollectionOwnershipLookup: false,
  directCheckout: vi.fn(async () => ({ url: 'https://checkout.example.test/session' })),
  directProviderConfigured: false,
  sentEmails: [] as Array<Record<string, any>>,
  sendEmailBehavior: vi.fn(async (_params: any) => ({
    success: true,
    queued: false,
    providerMessageId: `re_msg_${Math.random().toString(36).slice(2, 10)}`,
  })),
  pdfGeneratedFor: [] as string[],
  recipientLocaleByEmail: new Map<string, string>(),
}));

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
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

vi.mock('server/src/services/job.service', () => ({
  JobService: {
    create: vi.fn(async () => ({
      createJobDetail: vi.fn(async () => randomUUID()),
      updateJobDetailRecord: vi.fn(async () => undefined),
      updateJobStatus: vi.fn(async () => undefined),
    })),
  },
}));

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
  registerAlgaPayDeliveryHandlers,
  registerAlgaPayPublishHandlers,
  registerAlgaPayDelegationMutationHandlers,
  reportLocalInvoiceDeliveryStatus,
  setAlgaPayDeliveryRuntimeOverride,
  type AlgaPaySecretStore,
  type AlgaPayServerConfig,
} from '@alga-psa/billing/services/algapay';
import { finalizeInvoiceWithKnex } from '@alga-psa/billing/actions/invoiceModification';
import { getInvoiceEmailLinkContext } from '@alga-psa/billing/actions/invoiceEmailLinkContext';
import { resolveInvoiceCollectionOwner } from '@alga-psa/billing/services/invoiceCollectionOwner';
import { getAlgaPayPortalInvoiceContexts } from '@alga-psa/billing/services/algapay/payerAutopayService';
import { sendInvoiceEmailAction } from '@alga-psa/billing/actions/invoiceJobActions';
import { InvoiceEmailHandler, type InvoiceEmailJobData } from 'server/src/lib/jobs/handlers/invoiceEmailHandler';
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

  async function finalizeAndPublish(tenant: string, connectionId: string, invoiceId: string) {
    await finalizeInvoiceWithKnex(invoiceId, db, tenant, null, { internalValidation: true });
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
    host.clock.resetOffset();
    featureFlags.clearCache();
    featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, true);
    testRuntime.sentEmails = [];
    testRuntime.failCollectionOwnershipLookup = false;
    testRuntime.directProviderConfigured = false;
    testRuntime.directCheckout.mockClear();
    testRuntime.pdfGeneratedFor = [];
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
  });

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
        const request = await finalizeAndPublish(tenant, connectionId, invoice.invoiceId);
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
