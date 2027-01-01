import { createRequire } from 'node:module';
import { DelayedEmailQueue, type BaseEmailParams, type PdfProviderResult } from '@alga-psa/email';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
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
import { destroyTenantConnection, type AlgapayPreferencesJson } from '@alga-psa/db';

const testRuntime = vi.hoisted(() => ({
  tenant: '',
  userId: '',
  db: null as Knex | null,
  storageRoot: '',
  sentEmails: [] as Array<Record<string, any>>,
  sendEmailBehavior: vi.fn(async (_params: any) => ({
    success: true,
    queued: false,
    providerMessageId: `re_msg_${Math.random().toString(36).slice(2, 10)}`,
  })),
  pdfGeneratedFor: [] as string[],
  recipientLocaleByEmail: new Map<string, string>(),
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

vi.mock('@alga-psa/email', async (original) => ({
  ...await original<typeof import('@alga-psa/email')>(),
  TenantEmailService: {
    getInstance: vi.fn(() => ({
      sendEmail: async (params: BaseEmailParams, begin?: () => Promise<boolean>, observe?: PdfProviderResult) => {
        if (begin && !await begin()) return { success: false, metadata: { definitelyNotSent: true, errorCode: 'DISPATCH_CLAIM_LOST' } };
        testRuntime.sentEmails.push(params);
        const result = await testRuntime.sendEmailBehavior(params);
        await observe?.(result);
        return result;
      },
    })),
  },
}));

const { PDFDocument } = createRequire(import.meta.url)('pdf-lib') as typeof import('pdf-lib');
const fixtureDocument = await PDFDocument.create();
fixtureDocument.addPage().drawText('Local AlgaPay invoice delivery');
const fixturePdf = Buffer.from(await fixtureDocument.save());
const fixtureHash = createHash('sha256').update(fixturePdf).digest('hex');

vi.mock('@alga-psa/storage/StorageService', () => ({
  StorageService: {
    downloadFile: vi.fn(async () => ({ buffer: fixturePdf, metadata: { mime_type: 'application/pdf' } })),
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
        const generation_key = JSON.stringify(['v1', tenant, 'invoice', invoiceId, 'invoice', null]);
        if (existingAssoc) {
          return db('documents').where({ tenant, document_id: existingAssoc.document_id }).first();
        }
        const docId = randomUUID();
        const fileId = randomUUID();
        const actorUserId =
          userId && userId !== 'system' ? userId : testRuntime.userId;
        const name = `Invoice_${invoiceNumber}.pdf`;
        await writeFile(join(testRuntime.storageRoot, name), fixturePdf);
        await db('external_files').insert({
          tenant, file_id: fileId, file_name: name, original_name: name,
          storage_path: name, mime_type: 'application/pdf', file_size: fixturePdf.length, uploaded_by_id: actorUserId,
        });
        const [document] = await db('documents').insert({
          tenant,
          document_id: docId,
          document_name: name,
          storage_path: name,
          file_id: fileId, mime_type: 'application/pdf', generation_key, generation_sha256: fixtureHash,
          user_id: actorUserId,
          created_by: actorUserId,
          is_client_visible: false,
        }).returning('*');
        await db('document_associations').insert({
          tenant,
          association_id: randomUUID(),
          document_id: docId,
          entity_id: invoiceId,
          entity_type: 'invoice',
        });
        return document;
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
  reportLocalInvoiceDeliveryStatus,
  setAlgaPayDeliveryRuntimeOverride,
  type AlgaPaySecretStore,
  type AlgaPayServerConfig,
} from '@alga-psa/billing/services/algapay';
import { finalizeInvoiceWithKnex } from '@alga-psa/billing/actions/invoiceModification';
import { sendDelayedEmail } from '@alga-psa/billing/services/sendDelayedInvoiceEmail';
import { pdfDeliveryRecovery } from '@alga-psa/billing/services/pdfDeliverySettlement';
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

  let worker: DelayedEmailQueue;
  let redis: ReturnType<typeof import('redis').createClient>;
  async function freshDeliveryWorker() {
    await worker?.shutdown();
    worker = DelayedEmailQueue.getInstance({ baseDelayMs: 0, checkIntervalMs: 60_000 });
    await worker.initialize(async () => redis, sendDelayedEmail, pdfDeliveryRecovery);
  }

  beforeAll(async () => {
    testRuntime.storageRoot = await mkdtemp(join(tmpdir(), 'algapay-delivery-'));
    const redisUrl = process.env.RENDER_PROVENANCE_REDIS_URL ?? process.env.TEST_REDIS_URL;
    redis = (createRequire(import.meta.url)('redis') as typeof import('redis')).createClient({
      url: redisUrl,
      // Use a separate logical database when running against the shared CI Redis service.
      ...(redisUrl ? {} : {
        database: 14,
        password: process.env.REDIS_PASSWORD,
        socket: { host: process.env.REDIS_HOST ?? '127.0.0.1', port: Number(process.env.REDIS_PORT ?? 6379) },
      }),
    });
    await redis.connect();
    await freshDeliveryWorker();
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
    setEnv('ALGAPAY_ENVIRONMENT', CONFIG.environment);
    setEnv('ALGAPAY_INSTALLATION_ID', CONFIG.installationId);
    setEnv('ALGAPAY_BASE_URL', apiBaseUrl);
    setEnv('DB_NAME_SERVER', databaseName);
    await destroyTenantConnection();

    syncStore = createKnexAlgaPaySyncStore(db, () => host.clock.now(), {
      publishInvoiceDocuments: (trx, t, invoiceId, attachment) =>
        publishGeneratedDocumentsToClientWithDb(trx, t, 'invoice', invoiceId, attachment),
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
    await worker?.shutdown();
    await redis?.quit();
    if (testRuntime.storageRoot) await rm(testRuntime.storageRoot, { recursive: true, force: true });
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

  it('replays a scheduled resend with a Redis manual acceptance receipt', async () => {
    const tenant = await createTenant(db, 'Scheduled manual acceptance replay');
    const userId = await seedTenantUser(tenant);
    testRuntime.tenant = tenant;
    testRuntime.userId = userId;
    await seedLocalSmtpSender(tenant);
    const { connectionId } = await connectTenant(tenant);
    const { invoiceId, invoiceNumber } = await seedDraftInvoice(tenant, { billingEmail: 'replay@example.test' });
    const delegation = await finalizeAndPublish(tenant, connectionId, invoiceId);

    testRuntime.sendEmailBehavior.mockResolvedValueOnce({ success: false, queued: false });
    await expect(sendInvoiceEmailAction([invoiceId])).resolves.toMatchObject({ uncertainCount: 1 });
    const record = () => db('algapay_delivery_records').where({ tenant, delegation_id: delegation.delegation_id }).first();
    const { send_reference: sendReference } = await record();
    const attemptId = testRuntime.sentEmails[0].invoicePdfReservation.attemptId;
    const attempt = () => db('pdf_delivery_attempts').where({ tenant, attempt_id: attemptId }).first();
    expect(await attempt()).toMatchObject({ state: 'dispatching', operation_id: `algapay:${sendReference}` });
    const receiptKey = `alga-psa:email-ratelimit:data:${tenant}:pdf-delivery:algapay:${sendReference}`;
    await redis.set(receiptKey, `manual:${attemptId}`);
    onTestFinished(async () => { await redis.del(receiptKey); });

    const job = buildJobData(tenant, userId, [invoiceId], { isResend: true });
    const jobRow = () => db('jobs').where({ tenant, job_id: job.jobServiceId }).first();
    await db('jobs').insert({ tenant, job_id: job.jobServiceId, type: 'invoice_email', status: 'pending', user_id: userId });
    const { JobService } = await vi.importActual<typeof import('server/src/services/job.service')>('server/src/services/job.service');
    const service = new JobService({} as ConstructorParameters<typeof JobService>[0]);
    const jobModule = await import('server/src/services/job.service');

    const expected = {
      successCount: 1, pendingCount: 0, uncertainCount: 0, failureCount: 0,
      results: [{ invoiceId, invoiceNumber, status: 'sent', deliveryAttemptId: attemptId, manualReconciliationReference: attemptId }],
    };
    for (let replay = 0; replay < 2; replay++) {
      vi.mocked(jobModule.JobService.create).mockResolvedValueOnce(service);
      await expect(InvoiceEmailHandler.handle('manual-resend', job)).resolves.toMatchObject(expected);
      expect((await jobRow()).metadata.deliverySummary).toMatchObject(expected);
      expect(testRuntime.sentEmails).toHaveLength(1);
      expect(await record()).toMatchObject({ send_reference: sendReference, resend_count: 0 });
    }

    // A receipt under the right operation key still belongs to a specific attempt.
    await redis.set(receiptKey, `manual:${randomUUID()}`);
    const { readPreparedPdfDeliveryOutcome } = await import('@alga-psa/billing/services');
    await expect(readPreparedPdfDeliveryOutcome(tenant, `job:manual-resend:${invoiceId}`))
      .resolves.toMatchObject({ success: false, deliveryAttemptId: attemptId });
  }, 60_000);

  it.each(['uncertain', 'refusing'] as const)(
    'keeps an explicit local resend of an attempt in %s state unconfirmed in a mixed batch',
    async (state) => {
      const tenant = await createTenant(db, `Resend ${state} ${randomUUID().slice(0, 6)}`);
      testRuntime.tenant = tenant;
      testRuntime.userId = await seedTenantUser(tenant);
      await seedLocalSmtpSender(tenant);
      const { connectionId } = await connectTenant(tenant, {
        ach_debit: true, card: true, delegated_delivery: true, pdf_transfer: true,
      });
      const original = await seedDraftInvoice(tenant, {
        billingEmail: 'original@example.test', totalAmount: 10000,
        algapayPreferences: { share_contact: true, share_pdf: true },
      });
      const other = await seedDraftInvoice(tenant, {
        billingEmail: 'other@example.test', totalAmount: 20000,
        algapayPreferences: { share_contact: true, share_pdf: true },
      });
      const delegation = await finalizeAndPublish(tenant, connectionId, original.invoiceId);
      await finalizeAndPublish(tenant, connectionId, other.invoiceId);
      testRuntime.sendEmailBehavior.mockResolvedValueOnce({
        success: false, queued: false, metadata: { requiresReconciliation: true },
      });
      await expect(sendInvoiceEmailAction([original.invoiceId])).resolves.toMatchObject({ uncertainCount: 1 });
      const { send_reference: sendReference } = await db('algapay_delivery_records')
        .where({ tenant, delegation_id: delegation.delegation_id }).first();
      const attempt = () => db('pdf_delivery_attempts').where({ tenant, operation_id: `algapay:${sendReference}` });
      const { attempt_id: attemptId } = await attempt().first();
      await attempt().update({ state, ...(state === 'refusing' ? { failure_reason: 'refused' } : {}) });

      const result = await sendInvoiceEmailAction([original.invoiceId, other.invoiceId], undefined, undefined, { isResend: true });
      expect(result).toMatchObject({
        successCount: 1, uncertainCount: 1, pendingCount: 0, failureCount: 0,
        results: [
          { success: false, uncertain: true, manualReconciliationReference: attemptId, sendReference },
          { success: true },
        ],
      });
      expect('results' in result && result.results[0]).not.toHaveProperty('error');
      expect(testRuntime.sentEmails.map(({ entityId }) => entityId)).toEqual([original.invoiceId, other.invoiceId]);
      expect(await attempt().first()).toMatchObject({ state, attempt_id: attemptId });
    },
  );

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
      invoice_attachment: { tenant, invoiceId: single.invoiceId, sha256: fixtureHash },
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

    // Historical local acknowledgements preserve the sent status without
    // inferring the original attachment from whatever PDF is now filed.
    const deliveryRow = db('algapay_delivery_records').where({ tenant, delivery_id: singleDeliveryRow.delivery_id });
    await deliveryRow.clone().update({ invoice_attachment: null });
    const legacyRetry = await sendInvoiceEmailAction([single.invoiceId]);
    expect(legacyRetry).toMatchObject({
      successCount: 1,
      failureCount: 0,
      results: [{ success: true, publicationError: 'invoice-pdf-publication-failed' }],
    });
    expect(testRuntime.sentEmails).toHaveLength(1);
    await deliveryRow.update({ invoice_attachment: singleDeliveryRow.invoice_attachment });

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
    expect(queuedRes).toMatchObject({ successCount: 0, pendingCount: 1, failureCount: 0 });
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

    const queuedParams = testRuntime.sentEmails.at(-1)!;
    expect(queuedParams.invoicePdfReservation).toMatchObject({
      invoiceId: queuedInv.invoiceId,
      sha256: fixtureHash,
      attemptId: expect.any(String),
      localDelivery: { sendReference: queuedRow.send_reference, reportToAlgaPay: true },
    });
    const initialSends = testRuntime.sentEmails.length;
    expect(await sendInvoiceEmailAction([queuedInv.invoiceId])).toMatchObject({ pendingCount: 1, failureCount: 0 });
    expect(testRuntime.sentEmails).toHaveLength(initialSends);
    testRuntime.sendEmailBehavior.mockResolvedValueOnce({
      success: true, queued: false, providerMessageId: 're_local_delayed_ack',
    });
    await sendDelayedEmail(tenant, queuedParams as import('@alga-psa/email').BaseEmailParams);
    expect(await isInvoiceDocumentClientVisible(tenant, queuedInv.invoiceId)).toBe(true);
    expect(await db('algapay_delivery_records').where({ tenant, delivery_id: queuedRow.delivery_id }).first())
      .toMatchObject({ status: 'sent', acknowledged_at: expect.any(Date), provider_message_id: 're_local_delayed_ack' });
    const sends = testRuntime.sentEmails.length;
    await sendInvoiceEmailAction([queuedInv.invoiceId]);
    expect(testRuntime.sentEmails).toHaveLength(sends);
    await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });
    const delayedRemote = (
      await stateView<Array<DeliveryRecord & { connection_id: string }>>('deliveries')
    ).find((row) => row.send_reference === queuedRow.send_reference);
    expect(delayedRemote?.status).toBe('sent');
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

  it.each([
    ['immediate', 'acknowledgement'],
    ['background', 'acknowledgement'],
    ['delayed', 'acknowledgement'],
    ['immediate', 'journal acceptance'],
  ] as const)(
    'recovers a locally accepted %s email when %s fails',
    async (mode, fault) => {
      const tenant = await createTenant(db, `Delivery recovery ${mode} ${fault}`);
      const userId = await seedTenantUser(tenant);
      testRuntime.tenant = tenant;
      testRuntime.userId = userId;
      await seedLocalSmtpSender(tenant);
      const { connectionId } = await connectTenant(tenant);
      const { invoiceId, invoiceNumber } = await seedDraftInvoice(tenant, {
        billingEmail: 'recovery@example.test', totalAmount: 4500,
      });
      const delegation = await finalizeAndPublish(tenant, connectionId, invoiceId);
      const job = buildJobData(tenant, userId, [invoiceId]);
      if (mode === 'delayed') {
        testRuntime.sendEmailBehavior.mockImplementationOnce(async (params: BaseEmailParams) => {
          await worker.enqueue(tenant, params);
          return { success: true, queued: true, providerMessageId: '' };
        });
        await expect(sendInvoiceEmailAction([invoiceId])).resolves.toMatchObject({ pendingCount: 1 });
        testRuntime.sentEmails = [];
      }
      const interruptedTable = fault === 'journal acceptance' ? 'pdf_delivery_attempts' : 'algapay_delivery_records';
      const restoreDatabase = async () => {
        await db.raw('ALTER TABLE ?? DROP CONSTRAINT IF EXISTS fixture_ack_outage', [interruptedTable]);
      };
      onTestFinished(restoreDatabase);
      testRuntime.sendEmailBehavior.mockImplementationOnce(async () => {
        if (fault === 'journal acceptance') {
          await db.raw("ALTER TABLE pdf_delivery_attempts ADD CONSTRAINT fixture_ack_outage CHECK (state <> 'accepting') NOT VALID");
        } else {
          await db.raw('ALTER TABLE algapay_delivery_records ADD CONSTRAINT fixture_ack_outage CHECK (acknowledged_at IS NULL) NOT VALID');
        }
        return { success: true, queued: false, providerMessageId: 'fixture-accepted' };
      });
      const record = () => db('algapay_delivery_records')
        .where({ tenant, delegation_id: delegation.delegation_id, communication_key: 'original' }).first();
      if (mode === 'delayed') {
        expect(await worker.processReady()).toBe(0);
      } else {
        const result = mode === 'immediate'
          ? await sendInvoiceEmailAction([invoiceId])
          : await InvoiceEmailHandler.handle('recover-local', job);
        expect(result).toMatchObject({
          successCount: 1, failureCount: 0, results: [expect.objectContaining({ finalizationPending: true })],
        });
      }
      expect(testRuntime.sentEmails).toHaveLength(1);
      const reservation = testRuntime.sentEmails[0].invoicePdfReservation;
      const { documentId } = reservation;
      const { send_reference: sendReference } = await record();
      expect(await record()).toMatchObject({ acknowledged_at: null });
      expect(await db('documents').where({ tenant, document_id: documentId }).first()).toMatchObject({
        is_client_visible: false, invoice_delivery_attempts: [reservation.attemptId],
      });
      expect(await worker.getStats()).toMatchObject({ pendingCount: 1 });
      const params = testRuntime.sentEmails[0];
      const attemptId = params.invoicePdfReservation.attemptId;
      const attempt = () => db('pdf_delivery_attempts').where({ tenant, attempt_id: attemptId }).first();
      if (fault === 'journal acceptance') {
        expect(await attempt()).toMatchObject({ state: 'dispatching', receipt: null });
      }
      if (mode === 'delayed') {
        expect(params).not.toHaveProperty('templateProcessor');
        expect(params).toMatchObject({
          subject: expect.stringContaining(invoiceNumber),
          html: expect.stringContaining(invoiceNumber),
          text: expect.stringContaining(invoiceNumber),
        });
      }
      await expect(sendInvoiceEmailAction([invoiceId], undefined, undefined, { isResend: true }))
        .resolves.toMatchObject({ pendingCount: 1 });
      const resend = buildJobData(tenant, userId, [invoiceId], { isResend: true });
      await db('jobs').insert({ tenant, job_id: resend.jobServiceId, type: 'invoice_email', status: 'pending', user_id: userId });
      const { JobService } = await vi.importActual<typeof import('server/src/services/job.service')>('server/src/services/job.service');
      const service = new JobService({} as ConstructorParameters<typeof JobService>[0]);
      const jobModule = await import('server/src/services/job.service');
      const pending = {
        pendingCount: 1, successCount: 0, uncertainCount: 0, failureCount: 0,
        results: [{ invoiceId, status: 'pending', deliveryAttemptId: attemptId }],
      };
      for (let replay = 0; replay < 2; replay++) {
        vi.mocked(jobModule.JobService.create).mockResolvedValueOnce(service);
        const summary = await InvoiceEmailHandler.handle('intervening-resend', resend);
        expect(summary).toMatchObject(pending);
        expect(summary.results[0]).not.toHaveProperty('manualReconciliationReference');
        const stored = await db('jobs').where({ tenant, job_id: resend.jobServiceId }).first();
        expect(stored.metadata.deliverySummary).toMatchObject(pending);
        const details = await service.getJobDetails(resend.jobServiceId, db);
        expect(details).toEqual(expect.arrayContaining([expect.objectContaining({
          stepName: resend.steps[1].stepName,
          metadata: expect.objectContaining({ deliveryOutcome: 'pending', deliveryAttemptId: attemptId }),
        })]));
        expect(testRuntime.sentEmails).toHaveLength(1);
      }
      expect(testRuntime.sentEmails).toHaveLength(1);
      expect(await record()).toMatchObject({ send_reference: sendReference, resend_count: 0 });
      expect(await worker.getStats()).toMatchObject({ pendingCount: 1 });
      const billing = await import('@alga-psa/billing/services');
      const evidenceBeforeSettlement = await billing.readPreparedPdfDeliveryOutcome(tenant, `job:intervening-resend:${invoiceId}`);
      await restoreDatabase();
      await freshDeliveryWorker();
      expect(await worker.processReady()).toBe(1);
      expect(await worker.processReady()).toBe(0);
      expect(await attempt()).toMatchObject({ state: 'accepted', receipt: { providerMessageId: 'fixture-accepted' } });
      const sent = {
        successCount: 1, pendingCount: 0, uncertainCount: 0, failureCount: 0,
        results: [{ invoiceId, status: 'sent', deliveryAttemptId: attemptId }],
      };
      const resendRow = () => db('jobs').where({ tenant, job_id: resend.jobServiceId }).first();
      expect((await resendRow()).metadata.deliverySummary).toMatchObject(sent);
      // Let a replay read pre-settlement evidence just before it registers the observer.
      const read = vi.spyOn(billing, 'readPreparedPdfDeliveryOutcome').mockResolvedValueOnce(evidenceBeforeSettlement);
      try {
        vi.mocked(jobModule.JobService.create).mockResolvedValueOnce(service);
        await expect(InvoiceEmailHandler.handle('intervening-resend', resend)).resolves.toMatchObject(sent);
        expect((await resendRow()).metadata.deliverySummary).toMatchObject(sent);
      } finally {
        read.mockRestore();
      }
      expect(await record()).toMatchObject({
        send_reference: sendReference, status: 'sent', acknowledged_at: expect.any(Date),
        provider_message_id: 'fixture-accepted', invoice_attachment: { documentId },
      });
      const file = await db('documents').where({ tenant, document_id: documentId }).first();
      expect(file).toMatchObject({
        is_client_visible: true, invoice_delivery_attempts: [],
        generation_sha256: createHash('sha256').update(params.attachments[0].content).digest('hex'),
      });
      const storedBytes = await readFile(join(testRuntime.storageRoot, file.storage_path));
      expect(storedBytes).toEqual(params.attachments[0].content);
      expect((await PDFDocument.load(storedBytes)).getPageCount()).toBe(1);
      expect(await worker.getStats()).toMatchObject({ pendingCount: 0 });
      await expect(sendInvoiceEmailAction([invoiceId])).resolves.toMatchObject({ successCount: 1 });
      expect(testRuntime.sentEmails).toHaveLength(1);
    }, 60_000,
  );

  it.each((['immediate', 'background'] as const).flatMap((origin) =>
    [true, false].flatMap((accepted) => [true, false].map((observerOutage) => ({ origin, accepted, observerOutage }))),
  ))('settles an intervening resend from $origin (accepted=$accepted, observer outage=$observerOutage)', async ({ origin, accepted, observerOutage }) => {
    const tenant = await createTenant(db, `Observer ${origin} ${accepted}`);
    const userId = await seedTenantUser(tenant);
    testRuntime.tenant = tenant;
    testRuntime.userId = userId;
    await seedLocalSmtpSender(tenant);
    const { connectionId } = await connectTenant(tenant);
    const { invoiceId, invoiceNumber } = await seedDraftInvoice(tenant, {
      billingEmail: 'observer@example.test', totalAmount: 4500,
    });
    await finalizeAndPublish(tenant, connectionId, invoiceId);
    const original = buildJobData(tenant, userId, [invoiceId]);
    const observer = buildJobData(tenant, userId, [invoiceId], { isResend: true });
    for (const job of origin === 'immediate' ? [observer] : [original, observer]) {
      await db('jobs').insert({ tenant, job_id: job.jobServiceId, type: 'invoice_email', status: 'pending', user_id: userId });
    }
    const { JobService } = await vi.importActual<typeof import('server/src/services/job.service')>('server/src/services/job.service');
    const service = new JobService({} as ConstructorParameters<typeof JobService>[0]);
    const jobModule = await import('server/src/services/job.service');
    const create = vi.mocked(jobModule.JobService.create);
    create.mockResolvedValueOnce(service);
    if (origin === 'background') create.mockResolvedValueOnce(service);

    testRuntime.sendEmailBehavior.mockImplementationOnce(async (params: BaseEmailParams) => {
      await worker.enqueue(tenant, params);
      return { success: true, queued: true, providerMessageId: '' };
    });
    await expect(origin === 'immediate'
      ? sendInvoiceEmailAction([invoiceId])
      : InvoiceEmailHandler.handle('observer-origin', original)).resolves.toMatchObject({ pendingCount: 1 });
    const reservation = testRuntime.sentEmails[0].invoicePdfReservation;
    const binding = () => db('pdf_delivery_job_operations')
      .where({ tenant, operation_id: `job:observer-resend:${invoiceId}` }).first();
    const observerJob = () => db('jobs').where({ tenant, job_id: observer.jobServiceId }).first();
    const billing = await import('@alga-psa/billing/services');
    const observation = vi.spyOn(billing, 'observePreparedPdfDelivery');
    if (observerOutage) observation.mockRejectedValueOnce(new Error('Observer registration unavailable'));
    try {
      await expect(InvoiceEmailHandler.handle('observer-resend', observer)).resolves.toMatchObject({
        pendingCount: 1,
        results: [{
          deliveryAttemptId: reservation.attemptId,
          ...(observerOutage ? { progressRecordingFailed: true } : {}),
        }],
      });
      expect(observation).toHaveBeenCalledOnce();
    } finally {
      observation.mockRestore();
    }
    if (observerOutage) expect(await binding()).toBeUndefined();
    else expect(await binding()).toMatchObject({ attempt_id: reservation.attemptId });

    testRuntime.sendEmailBehavior.mockResolvedValueOnce({
      success: accepted, queued: false, providerMessageId: 'observer-provider-result',
      ...(!accepted ? { metadata: { definitelyNotSent: true } } : {}),
    });
    await freshDeliveryWorker();
    await worker.processReady();
    await freshDeliveryWorker();
    expect(await worker.processReady()).toBe(0);
    expect(testRuntime.sentEmails).toHaveLength(2);
    expect(await isInvoiceDocumentClientVisible(tenant, invoiceId)).toBe(accepted);
    const verdict = {
      invoiceId, invoiceNumber, deliveryAttemptId: reservation.attemptId,
      status: accepted ? 'sent' : 'failed',
      guidance: accepted ? 'deliveryRecorded' : 'providerRefused',
    };
    if (observerOutage) {
      expect((await observerJob()).metadata.deliverySummary).toMatchObject({ pendingCount: 1 });
      expect(await binding()).toBeUndefined();
      create.mockResolvedValueOnce(service);
      const replay = await InvoiceEmailHandler.handle('observer-resend', observer);
      expect(replay).toMatchObject({
        pendingCount: 0, successCount: accepted ? 1 : 0, failureCount: accepted ? 0 : 1,
        results: [verdict],
      });
      expect((await observerJob()).metadata.deliverySummary).toEqual(replay);
      expect(await binding()).toMatchObject({ attempt_id: reservation.attemptId });
      create.mockResolvedValueOnce(service);
      await expect(InvoiceEmailHandler.handle('observer-resend', observer)).resolves.toEqual(replay);
      expect(testRuntime.sentEmails).toHaveLength(2);
    }
    for (const job of origin === 'immediate' ? [observer] : [original, observer]) {
      const jobRow = await db('jobs').where({ tenant, job_id: job.jobServiceId }).first();
      expect(jobRow.metadata.deliverySummary).toMatchObject({
        pendingCount: 0, results: [verdict],
      });
      const details = (await service.getJobDetails(job.jobServiceId, db))
        .sort((first, second) => first.stepName.localeCompare(second.stepName));
      expect(details.map(({ status }) => status)).toEqual([accepted ? 'completed' : 'failed', 'completed']);
      expect(details[0].metadata).toMatchObject({ deliveryAttemptId: reservation.attemptId, deliveryOutcome: verdict.status, guidance: verdict.guidance });
    }
  }, 60_000);

  async function retainOnlyLegacyPsaAcknowledgement(tenant: string) {
    const { attemptId, localDelivery } = testRuntime.sentEmails[0].invoicePdfReservation;
    const operationId = `algapay:${localDelivery.sendReference}`;
    // These cases exercise the communication-only path used by legacy sends.
    // Journal-backed jobs repair details through the observer transaction.
    await db('pdf_delivery_attempts').where({ tenant, attempt_id: attemptId }).update({ operation_id: null });
    await redis.del(`alga-psa:email-ratelimit:data:${tenant}:pdf-delivery:${operationId}`);
  }

  it.each([
    ['algapay', 'detail'], ['algapay', 'progress'], ['psa', 'detail'], ['psa', 'progress'],
  ] as const)('keeps %s acknowledgement through a failed %s write and replays progress without sending', async (owner, write) => {
    const tenant = await createTenant(db, `Acknowledged ${owner} ${write}`);
    const userId = await seedTenantUser(tenant);
    testRuntime.tenant = tenant;
    testRuntime.userId = userId;
    const { connectionId, remoteConnectionId } = await connectTenant(tenant, {
      ach_debit: true, card: true, delegated_delivery: true, pdf_transfer: true,
    });
    const invoice = await seedDraftInvoice(tenant, {
      billingEmail: 'progress-fault@client.example',
      totalAmount: 31000,
      algapayPreferences: { share_contact: true, share_pdf: true },
    });
    const delegation = await finalizeAndPublish(tenant, connectionId, invoice.invoiceId);
    const job = buildJobData(tenant, userId, [invoice.invoiceId], { isResend: owner === 'algapay' });
    if (owner === 'psa') {
      await seedLocalSmtpSender(tenant);
      await expect(sendInvoiceEmailAction([invoice.invoiceId])).resolves.toMatchObject({ successCount: 1 });
      expect(testRuntime.sentEmails).toHaveLength(1);
      await makeEngine().dispatchOutbox(tenant, connectionId, { limit: 10 });
      await retainOnlyLegacyPsaAcknowledgement(tenant);
    }
    const delegatedDispatch = vi.spyOn(AlgaPayClient.prototype, 'createDelivery');
    onTestFinished(() => { delegatedDispatch.mockRestore(); });
    const { JobService } = await import('server/src/services/job.service');
    const create = vi.mocked(JobService.create);
    const detail = vi.fn(async (_id: string, _status: unknown, metadata?: Record<string, unknown>) => {
      if (write === 'detail' && metadata?.deliveryOutcome === 'sent') throw new Error('Injected detail outage');
    });
    const progress = vi.fn(async (_id: string, _status: unknown, metadata: { stepResult?: { deliveryOutcome?: string } }) => {
      if (write === 'progress' && metadata.stepResult?.deliveryOutcome === 'sent') throw new Error('Injected progress outage');
    });
    create.mockResolvedValueOnce({
      createJobDetail: async () => randomUUID(), updateJobDetailRecord: detail, updateJobStatus: progress,
    } as unknown as Awaited<ReturnType<typeof JobService.create>>);

    await expect(InvoiceEmailHandler.handle('acknowledged-progress', job)).resolves.toMatchObject({
      successCount: 1, failureCount: 0,
      results: [{ invoiceId: invoice.invoiceId, status: 'sent', progressRecordingFailed: true }],
    });
    await expect(InvoiceEmailHandler.handle('acknowledged-progress', job)).resolves.toMatchObject({
      successCount: 1, failureCount: 0, results: [{ invoiceId: invoice.invoiceId, status: 'sent' }],
    });
    const remote = (await stateView<Array<DeliveryRecord & { connection_id: string }>>('deliveries'))
      .filter((row) => row.connection_id === remoteConnectionId && row.request_id === delegation.remote_request_id);
    expect(remote).toHaveLength(1);
    expect(delegatedDispatch).toHaveBeenCalledTimes(owner === 'algapay' ? 1 : 0);
    expect(testRuntime.sentEmails).toHaveLength(owner === 'psa' ? 1 : 0);
  }, 60_000);

  it.each([
    ['psa', 'create', 'single'], ['psa', 'processing', 'single'],
    ['psa', 'create', 'mixed'], ['psa', 'processing', 'mixed'],
    ['algapay', 'create', 'single'], ['algapay', 'processing', 'single'],
    ['algapay', 'create', 'mixed'], ['algapay', 'processing', 'mixed'],
  ] as const)('keeps an acknowledged %s scheduled retry Sent after a PDF %s write fails in a %s job', async (owner, write, batch) => {
    const tenant = await createTenant(db, `Scheduled acknowledgement ${owner} ${write} ${batch}`);
    const userId = await seedTenantUser(tenant);
    testRuntime.tenant = tenant;
    testRuntime.userId = userId;
    if (owner === 'psa') await seedLocalSmtpSender(tenant);
    const { connectionId, remoteConnectionId } = await connectTenant(tenant, {
      ach_debit: true, card: true, delegated_delivery: true, pdf_transfer: true,
    });
    const sharing = { share_contact: true, share_pdf: true };
    const invoice = await seedDraftInvoice(tenant, {
      billingEmail: 'acknowledged@example.test', algapayPreferences: sharing,
    });
    const delegation = await finalizeAndPublish(tenant, connectionId, invoice.invoiceId);
    const otherInvoices = [];
    if (batch === 'mixed') {
      const next = await seedDraftInvoice(tenant, { billingEmail: 'next@example.test', algapayPreferences: sharing });
      await finalizeAndPublish(tenant, connectionId, next.invoiceId);
      const voided = await seedDraftInvoice(tenant);
      await db('invoices').where({ tenant, invoice_id: voided.invoiceId }).update({ status: 'cancelled' });
      otherInvoices.push({ ...next, status: 'sent' }, { ...voided, status: 'failed' });
    }

    const job = buildJobData(tenant, userId, [invoice.invoiceId, ...otherInvoices.map(({ invoiceId }) => invoiceId)], { isResend: owner === 'algapay' });
    const dispatch = vi.spyOn(AlgaPayClient.prototype, 'createDelivery');
    onTestFinished(() => dispatch.mockRestore());
    const executionId = 'acknowledged-early-progress';
    const jobRow = () => db('jobs').where({ tenant, job_id: job.jobServiceId }).first();
    await db('jobs').insert({ tenant, job_id: job.jobServiceId, type: 'invoice_email', status: 'pending', user_id: userId });
    if (owner === 'algapay') {
      await expect(InvoiceEmailHandler.handle(executionId, { ...job, invoiceIds: [invoice.invoiceId] })).resolves.toMatchObject({ successCount: 1 });
    } else {
      await expect(sendInvoiceEmailAction([invoice.invoiceId])).resolves.toMatchObject({ successCount: 1 });
      await retainOnlyLegacyPsaAcknowledgement(tenant);
    }
    expect(await db('algapay_delivery_records').where({ tenant, delegation_id: delegation.delegation_id }).first())
      .toMatchObject({ owner, status: 'sent', acknowledged_at: expect.any(Date) });

    const { JobService } = await vi.importActual<typeof import('server/src/services/job.service')>('server/src/services/job.service');
    const service = new JobService({} as ConstructorParameters<typeof JobService>[0]);
    const jobModule = await import('server/src/services/job.service');
    const create = vi.mocked(jobModule.JobService.create);

    const fault = new Error('Injected initial PDF progress write outage');
    const injectFault = vi.fn(() => { throw fault; });
    if (write === 'create') {
      const createDetail = service.createJobDetail.bind(service);
      vi.spyOn(service, 'createJobDetail').mockImplementation(async (...args) => {
        if (args[1] === job.steps[0].stepName && injectFault.mock.calls.length === 0) injectFault();
        return createDetail(...args);
      });
    } else {
      const updateDetail = service.updateJobDetailRecord.bind(service);
      vi.spyOn(service, 'updateJobDetailRecord').mockImplementation(async (...args) => {
        const [, status, metadata] = args;
        if (status === 'processing' && metadata?.invoiceId === invoice.invoiceId &&
            typeof metadata.details === 'string' && metadata.details.startsWith('Recording PDF progress for Invoice #') &&
            injectFault.mock.calls.length === 0) injectFault();
        return updateDetail(...args);
      });
    }

    const sent = { invoiceId: invoice.invoiceId, invoiceNumber: invoice.invoiceNumber, status: 'sent' };
    const expectedSummary = {
      successCount: batch === 'mixed' ? 2 : 1,
      failureCount: batch === 'mixed' ? 1 : 0,
      pendingCount: 0, uncertainCount: 0, suppressedCount: 0,
      results: [
        sent,
        ...otherInvoices.map(({ invoiceId, invoiceNumber, status }) => ({ invoiceId, invoiceNumber, status })),
      ],
    };
    const expectedDeliveries = [invoice.invoiceId, ...otherInvoices.filter(({ status }) => status === 'sent').map(({ invoiceId }) => invoiceId)];
    expect(testRuntime.sendEmailBehavior).toHaveBeenCalledTimes(owner === 'psa' ? 1 : 0);
    expect(dispatch).toHaveBeenCalledTimes(owner === 'algapay' ? 1 : 0);
    for (const recovering of [false, true]) {
      create.mockResolvedValueOnce(service);
      const summary = await InvoiceEmailHandler.handle(executionId, job);
      expect(injectFault).toHaveBeenCalledTimes(1);
      const persisted = await jobRow();
      expect(persisted.status).toBe('completed');
      for (const result of [summary, persisted.metadata.deliverySummary]) {
        expect(result).toMatchObject(expectedSummary);
        // The acknowledged row carries only the Sent result and an optional progress warning.
        expect(result.results[0]).toEqual(recovering ? sent : { ...sent, progressRecordingFailed: true });
      }
      expect(testRuntime.sendEmailBehavior).toHaveBeenCalledTimes(owner === 'psa' ? expectedDeliveries.length : 0);
      if (owner === 'psa') {
        expect(testRuntime.sentEmails.map(({ entityId }) => entityId)).toEqual(expectedDeliveries);
      } else {
        expect(dispatch).toHaveBeenCalledTimes(expectedDeliveries.length);
        const remote = (await stateView<Array<DeliveryRecord & { connection_id: string }>>('deliveries'))
          .filter((row) => row.connection_id === remoteConnectionId && row.request_id === delegation.remote_request_id);
        expect(remote).toHaveLength(1);
      }
    }
    const acknowledgedDetails = (await service.getJobDetails(job.jobServiceId, db))
      .filter(({ metadata }) => metadata?.invoiceId === invoice.invoiceId);
    expect(acknowledgedDetails).toHaveLength(2);
    expect(acknowledgedDetails).toEqual(expect.arrayContaining([
      expect.objectContaining({ stepName: job.steps[0].stepName, status: 'completed' }),
      expect.objectContaining({ stepName: job.steps[1].stepName, status: 'completed', metadata: expect.objectContaining({ deliveryOutcome: 'sent' }) }),
    ]));
    expect(testRuntime.pdfGeneratedFor.filter((id) => id === invoice.invoiceId)).toHaveLength(1);
  }, 60_000);

  it('preserves Sent and Pending when persisted scheduled replay cannot look up invoices', async () => {
    const tenant = await createTenant(db, 'Mixed scheduled lookup replay');
    const userId = await seedTenantUser(tenant);
    testRuntime.tenant = tenant;
    testRuntime.userId = userId;
    const { connectionId, remoteConnectionId } = await connectTenant(tenant, {
      ach_debit: true, card: true, delegated_delivery: true, pdf_transfer: true,
    });
    const delegated = await seedDraftInvoice(tenant, {
      billingEmail: 'delegated-lookup@example.test',
      algapayPreferences: { share_contact: true, share_pdf: true },
    });
    await finalizeAndPublish(tenant, connectionId, delegated.invoiceId);
    await expect(sendInvoiceEmailAction([delegated.invoiceId], undefined, undefined, { deliveryMode: 'delegated' }))
      .resolves.toMatchObject({ successCount: 1 });
    await seedLocalSmtpSender(tenant);
    const queued = await seedDraftInvoice(tenant, { billingEmail: 'queued-lookup@example.test' });
    const job = buildJobData(tenant, userId, [delegated.invoiceId, queued.invoiceId]);
    const executionId = 'mixed-lookup-replay';
    const { JobService } = await vi.importActual<typeof import('server/src/services/job.service')>('server/src/services/job.service');
    const service = new JobService({} as ConstructorParameters<typeof JobService>[0]);
    const create = vi.mocked((await import('server/src/services/job.service')).JobService.create);
    const jobRow = () => db('jobs').where({ tenant, job_id: job.jobServiceId }).first();
    const details = () => db('job_details').where({ tenant, job_id: job.jobServiceId }).orderBy('detail_id');
    const remoteEmails = async () => (await stateView<Array<DeliveryRecord & { connection_id: string }>>('deliveries'))
      .filter((row) => row.connection_id === remoteConnectionId);
    await db('jobs').insert({ tenant, job_id: job.jobServiceId, type: 'invoice_email', status: 'pending', user_id: userId });
    const replay = () => {
      create.mockResolvedValueOnce(service);
      return InvoiceEmailHandler.handle(executionId, job);
    };
    testRuntime.sendEmailBehavior.mockImplementationOnce(async (params: BaseEmailParams) => {
      await worker.enqueue(tenant, params);
      return { success: true, queued: true, providerMessageId: '' };
    });
    const original = await replay();
    const pending = original.results.find(({ invoiceId }) => invoiceId === queued.invoiceId);
    expect(original).toMatchObject({ successCount: 1, pendingCount: 1, failureCount: 0 });
    expect(original.results[0].deliveryAttemptId).toBeUndefined();
    expect(pending?.deliveryAttemptId).toBeTruthy();
    expect(await remoteEmails()).toHaveLength(1);
    expect(testRuntime.sentEmails).toHaveLength(1);

    const serverDb = await import('server/src/lib/db/db');
    const getConnection = serverDb.getConnection;
    const lookupFault = vi.fn(async () => { throw new Error('Injected invoice lookup outage'); });
    const connection = vi.spyOn(serverDb, 'getConnection').mockImplementation((tenantId) =>
      tenantId ? getConnection(tenantId) : lookupFault());
    try {
      const summary = await replay();
      expect(summary).toMatchObject({ successCount: 1, pendingCount: 1, failureCount: 0 });
      expect(summary.results.map(({ status, deliveryAttemptId }) => ({ status, deliveryAttemptId }))).toEqual([
        { status: 'sent', deliveryAttemptId: undefined },
        { status: 'pending', deliveryAttemptId: pending?.deliveryAttemptId },
      ]);
      expect((await jobRow()).metadata.deliverySummary).toEqual(summary);
      expect(summary.results.map(({ invoiceNumber }) => invoiceNumber)).toEqual([delegated.invoiceNumber, queued.invoiceNumber]);
      for (const outcome of summary.results) {
        expect(outcome.error).toBeUndefined();
        expect(outcome.guidance).not.toBe('providerRefused');
        expect(outcome.guidance).not.toBe('preflightExhausted');
      }
      expect(lookupFault).not.toHaveBeenCalled();
    } finally {
      connection.mockRestore();
    }
    const recorded = await details();
    const summary = await replay();
    expect((await jobRow()).metadata.deliverySummary).toEqual(summary);
    expect((await details()).map(({ detail_id }) => detail_id)).toEqual(recorded.map(({ detail_id }) => detail_id));
    expect(await remoteEmails()).toHaveLength(1);
    expect(testRuntime.sentEmails).toHaveLength(1);
    expect(testRuntime.pdfGeneratedFor).toEqual([delegated.invoiceId, queued.invoiceId]);
    await expect(worker.processReady()).resolves.toBe(1);
    expect(testRuntime.sentEmails).toHaveLength(2);
  }, 60_000);

  const replayOutcomes = ['psa', 'delegated', 'queued', 'unconfirmed'] as const;
  const replayFaults = ['lookup', 'detail creation', 'progress write', 'observer', 'Redis settlement', 'PostgreSQL settlement'] as const;
  it.each(replayOutcomes.flatMap((kind) => replayFaults.map((fault) => ({ kind, fault }))))(
    'preserves $kind on scheduled replay with a $fault fault',
    async ({ kind, fault }) => {
      const tenant = await createTenant(db, `Replay matrix ${kind} ${fault}`);
      const userId = await seedTenantUser(tenant);
      testRuntime.tenant = tenant;
      testRuntime.userId = userId;
      const delegated = kind === 'delegated';
      const invoice = await seedDraftInvoice(tenant, {
        billingEmail: 'replay-matrix@example.test',
        algapayPreferences: { share_contact: true, share_pdf: true },
      });
      const dispatch = vi.spyOn(AlgaPayClient.prototype, 'createDelivery');
      onTestFinished(() => dispatch.mockRestore());
      if (delegated) {
        const { connectionId } = await connectTenant(tenant, {
          ach_debit: true, card: true, delegated_delivery: true, pdf_transfer: true,
        });
        await finalizeAndPublish(tenant, connectionId, invoice.invoiceId);
      } else {
        await seedLocalSmtpSender(tenant);
      }
      const job = buildJobData(tenant, userId, [invoice.invoiceId]);
      const executionId = randomUUID();
      const jobRow = () => db('jobs').where({ tenant, job_id: job.jobServiceId }).first();
      const details = () => db('job_details').where({ tenant, job_id: job.jobServiceId });
      await db('jobs').insert({ tenant, job_id: job.jobServiceId, type: 'invoice_email', status: 'pending', user_id: userId });
      const module = await import('server/src/services/job.service');
      const { JobService } = await vi.importActual<typeof module>('server/src/services/job.service');
      const service = new JobService({} as ConstructorParameters<typeof JobService>[0]);
      const replay = () => {
        vi.mocked(module.JobService.create).mockResolvedValueOnce(service);
        return InvoiceEmailHandler.handle(executionId, job);
      };
      const outage = new Error(`Injected ${fault} outage`);
      const redisWrite = vi.spyOn(redis, 'eval');
      const interruptSettlement = vi.fn(async () => { throw outage; });
      const initialDelivery = async (params: BaseEmailParams) => {
        if (kind === 'queued') await worker.enqueue(tenant, params);
        if (fault === 'Redis settlement') redisWrite.mockImplementation(interruptSettlement);
        return { success: kind !== 'unconfirmed', queued: kind === 'queued', providerMessageId: '' };
      };
      if (!delegated) testRuntime.sendEmailBehavior.mockImplementationOnce(initialDelivery);
      let original;
      try {
        original = (await replay()).results[0];
        if (fault === 'Redis settlement' && (kind === 'queued' || kind === 'psa')) {
          expect(interruptSettlement).toHaveBeenCalled();
        } else {
          expect(interruptSettlement).not.toHaveBeenCalled();
        }
      } finally {
        redisWrite.mockRestore();
      }
      const status = kind === 'queued' ? 'pending' : kind === 'unconfirmed' ? 'uncertain' : 'sent';
      expect(original.status).toBe(status);
      expect(Boolean(original.deliveryAttemptId)).toBe(!delegated);

      const serverDb = await import('server/src/lib/db/db');
      const billing = await import('@alga-psa/billing/services');
      const disconnect = vi.fn(async () => { throw outage; });
      if (fault === 'lookup' && delegated) {
        const jobRecord = await jobRow();
        // Older summary rows can lack the display number.
        delete jobRecord.metadata.deliverySummary.results[0].invoiceNumber;
        await db('jobs').where({ tenant, job_id: job.jobServiceId }).update({ metadata: jobRecord.metadata });
      }
      if (fault === 'detail creation' || fault === 'progress write') {
        await details().del();
      }
      const getConnection = serverDb.getConnection;
      const lookup = vi.spyOn(serverDb, 'getConnection').mockImplementation((tenantId) =>
        fault === 'lookup' && !tenantId ? disconnect() : getConnection(tenantId));
      const createDetail = vi.spyOn(service, 'createJobDetail');
      const updateDetail = vi.spyOn(service, 'updateJobDetailRecord');
      const observe = vi.spyOn(billing, 'observePreparedPdfDelivery');
      const redisRead = vi.spyOn(worker, 'readPdfOperation');
      const updateJob = vi.spyOn(service, 'updateJobStatus');
      if (fault === 'detail creation') createDetail.mockRejectedValueOnce(outage);
      if (fault === 'progress write') updateJob.mockRejectedValueOnce(outage);
      if (fault === 'observer') observe.mockRejectedValueOnce(outage);
      if (fault === 'Redis settlement') redisRead.mockRejectedValueOnce(outage);
      // Force the observer transaction to roll back its job settlement.
      const dropConstraint = () => db.raw('ALTER TABLE job_details DROP CONSTRAINT IF EXISTS fixture_settlement_outage');
      if (fault === 'PostgreSQL settlement') {
        await db.raw(`ALTER TABLE job_details ADD CONSTRAINT fixture_settlement_outage
          CHECK (status <> 'completed' OR (metadata->>'deliveryAttemptId') IS NULL) NOT VALID`);
      }
      try {
        const summary = await replay();
        expect(summary).toMatchObject({ failureCount: 0, results: [{
          invoiceId: invoice.invoiceId, status,
        }] });
        expect(summary.results[0].deliveryAttemptId).toBe(original.deliveryAttemptId);
        expect(summary.results[0].manualReconciliationReference).toBe(original.manualReconciliationReference);
        expect((await jobRow()).metadata.deliverySummary).toEqual(summary);
        expect(summary.results[0].guidance).not.toBe('providerRefused');
        expect(summary.results[0].guidance).not.toBe('preflightExhausted');
        if (fault === 'lookup') expect(disconnect).toHaveBeenCalledTimes(delegated ? 1 : 0);
        if (fault === 'detail creation') expect(createDetail).toHaveBeenCalledTimes(delegated ? 1 : 0);
        if (fault === 'progress write' && !delegated) expect(updateDetail).not.toHaveBeenCalled();
        expect(observe).toHaveBeenCalledTimes(delegated ? 0 : 1);
        if (fault === 'Redis settlement' && (kind === 'queued' || kind === 'psa')) expect(redisRead).not.toHaveBeenCalled();
        const recordingFailed = fault === 'progress write' ||
          (delegated && (fault === 'lookup' || fault === 'detail creation')) ||
          (!delegated && (fault === 'observer' || fault === 'PostgreSQL settlement'));
        expect(Boolean(summary.results[0].progressRecordingFailed)).toBe(recordingFailed);
      } finally {
        lookup.mockRestore();
        createDetail.mockRestore();
        updateDetail.mockRestore();
        observe.mockRestore();
        redisRead.mockRestore();
        updateJob.mockRestore();
        if (fault === 'PostgreSQL settlement') await dropConstraint();
      }

      await expect(replay()).resolves.toMatchObject({ results: [{ status }] });
      const repaired = (await details()).map(({ detail_id, status }) => ({ detail_id, status }));
      expect(repaired).toHaveLength(2);
      expect(repaired.every(({ status }) => status === 'completed')).toBe(true);
      await expect(replay()).resolves.toMatchObject({ results: [{ status }] });
      expect((await details()).map(({ detail_id }) => detail_id).sort()).toEqual(repaired.map(({ detail_id }) => detail_id).sort());
      expect(testRuntime.pdfGeneratedFor).toEqual([invoice.invoiceId]);
      expect(dispatch).toHaveBeenCalledTimes(delegated ? 1 : 0);
      expect(testRuntime.sentEmails).toHaveLength(delegated ? 0 : 1);
      if (kind === 'queued') await expect(worker.processReady()).resolves.toBe(1);
    },
    60_000,
  );

  it('reuses completed details and repairs gaps in a persisted delegated delivery despite changed send inputs', async () => {
    const tenant = await createTenant(db, 'Persisted delegated replay');
    const userId = await seedTenantUser(tenant);
    testRuntime.tenant = tenant;
    testRuntime.userId = userId;
    const { connectionId, remoteConnectionId } = await connectTenant(tenant, {
      ach_debit: true, card: true, delegated_delivery: true, pdf_transfer: true,
    });
    const invoice = await seedDraftInvoice(tenant, {
      billingEmail: 'persisted@example.test',
      algapayPreferences: { share_contact: true, share_pdf: true },
    });
    const delegation = await finalizeAndPublish(tenant, connectionId, invoice.invoiceId);
    const job = buildJobData(tenant, userId, [invoice.invoiceId], { isResend: true });
    const executionId = 'persisted-delegated-replay';
    const { JobService } = await vi.importActual<typeof import('server/src/services/job.service')>('server/src/services/job.service');
    const service = new JobService({} as ConstructorParameters<typeof JobService>[0]);
    const create = vi.mocked((await import('server/src/services/job.service')).JobService.create);
    const jobRow = () => db('jobs').where({ tenant, job_id: job.jobServiceId }).first();
    await db('jobs').insert({ tenant, job_id: job.jobServiceId, type: 'invoice_email', status: 'pending', user_id: userId });
    const replay = async (progressRecordingFailed = false) => {
      create.mockResolvedValueOnce(service);
      const sent = {
        invoiceId: invoice.invoiceId, invoiceNumber: invoice.invoiceNumber, status: 'sent',
        ...(progressRecordingFailed ? { progressRecordingFailed: true } : {}),
      };
      const summary = await InvoiceEmailHandler.handle(executionId, job);
      expect(summary).toMatchObject({ successCount: 1, failureCount: 0 });
      expect(summary.results).toEqual([sent]);
      expect((await jobRow()).metadata.deliverySummary).toEqual(summary);
    };
    await replay();
    expect(await db('algapay_delivery_records').where({ tenant, delegation_id: delegation.delegation_id }).first())
      .toMatchObject({ owner: 'algapay', status: 'sent', acknowledged_at: expect.any(Date) });
    const details = () => db('job_details').where({ tenant, job_id: job.jobServiceId }).orderBy('step_name');
    const original = await details();
    expect(original.map(({ status }) => status)).toEqual(['completed', 'completed']);

    const updateDetail = service.updateJobDetailRecord.bind(service);
    const processingFault = vi.fn(() => { throw new Error('Injected replay processing outage'); });
    vi.spyOn(service, 'updateJobDetailRecord').mockImplementation(async (...args) => {
      if (args[1] === 'processing' && !processingFault.mock.calls.length) processingFault();
      return updateDetail(...args);
    });

    // Completed steps should never reenter processing, even after recipient
    // removal, opt-out of PDF sharing, and the onset of payment suppression.
    await replay();
    const client = () => db('clients').where({ tenant, client_id: invoice.clientId });
    await client().update({ billing_email: null });
    await db('client_locations').where({ tenant, client_id: invoice.clientId }).update({ email: null });
    const { resolveInvoiceBillingRecipient } = await import('@alga-psa/billing/services');
    await expect(resolveInvoiceBillingRecipient({ knexOrTrx: db, tenantId: tenant, clientId: invoice.clientId }))
      .resolves.toMatchObject({ recipientSource: 'none' });
    await replay();
    await client().update({ billing_email: 'persisted@example.test' });
    await db('invoices').where({ tenant, invoice_id: invoice.invoiceId })
      .update({ algapay_preferences: JSON.stringify({ share_contact: false, share_pdf: false }) });
    await replay();
    await db('invoices').where({ tenant, invoice_id: invoice.invoiceId })
      .update({ algapay_preferences: JSON.stringify({ share_contact: true, share_pdf: true }) });
    await db('algapay_invoice_delegations').where({ tenant, delegation_id: delegation.delegation_id })
      .update({ state: 'collection_pending' });
    await replay();
    expect(processingFault).not.toHaveBeenCalled();
    expect(await details()).toEqual(original);

    const pdf = original.find(({ step_name }) => step_name === job.steps[0].stepName)!;
    const email = original.find(({ step_name }) => step_name === job.steps[1].stepName)!;
    await db('job_details').where({ tenant, detail_id: pdf.detail_id }).update({ status: 'pending' });
    await db('job_details').where({ tenant, detail_id: email.detail_id }).delete();
    await replay(true);
    expect(processingFault).toHaveBeenCalledOnce();
    expect(await details()).toMatchObject([{ detail_id: pdf.detail_id, status: 'pending' }]);
    await replay();
    const repaired = await details();
    expect(repaired).toHaveLength(2);
    expect(repaired.find(({ detail_id }) => detail_id === pdf.detail_id)?.status).toBe('completed');
    expect(repaired.find(({ step_name }) => step_name === email.step_name)).toMatchObject({
      status: 'completed', metadata: { deliveryOutcome: 'sent' },
    });
    await replay();
    expect(await details()).toEqual(repaired);
    expect(testRuntime.pdfGeneratedFor.filter((id) => id === invoice.invoiceId)).toHaveLength(1);
    const remote = (await stateView<Array<DeliveryRecord & { connection_id: string }>>('deliveries'))
      .filter((row) => row.connection_id === remoteConnectionId && row.request_id === delegation.remote_request_id);
    expect(remote).toHaveLength(1);
    expect(testRuntime.sentEmails).toHaveLength(0);
  }, 60_000);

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
