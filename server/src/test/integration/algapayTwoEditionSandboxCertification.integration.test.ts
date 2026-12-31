import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import knex, { type Knex } from 'knex';
import { EmulatorHost } from '@alga-psa/emulator-host';
import algapay from '@alga-psa/emulator-algapay';
import {
  ALGAPAY_CONTRACT_VERSION,
  ALGAPAY_SCHEMA_VERSION,
  ALGAPAY_SUPPORTED_FINANCIAL_SCHEMA_VERSIONS,
  AlgaPayClient,
  HostedUrlSchema,
  type AlgaPayRetryConfig,
  type PaymentRequest,
} from '@alga-psa/shared/lib/algapay';
import { featureFlags } from '@alga-psa/core/server';
import { destroyTenantConnection, type AlgapayPreferencesJson } from '@alga-psa/db';

const authContext = vi.hoisted(() => ({
  tenant: '',
  userId: '00000000-0000-4000-8000-000000000015',
  userType: 'internal' as 'internal' | 'client',
}));

const eePaymentSpies = vi.hoisted(() => ({
  startInvoiceAutopay: vi.fn(async (_tenantId: string, _invoiceId: string) => undefined),
  chargeInvoiceNow: vi.fn(async (_tenantId: string, _invoiceId: string) => undefined),
  signalInvoiceSettled: vi.fn(async (_tenantId: string, _invoiceId: string) => undefined),
  hasEnabledProvider: vi.fn(async () => true),
}));

const publishedWorkflowEvents = vi.hoisted(
  () =>
    [] as Array<{
      eventType: string;
      payload: Record<string, unknown>;
      ctx: Record<string, unknown>;
      idempotencyKey?: string;
    }>,
);

const activeSecretStore = vi.hoisted(() => ({
  current: null as {
    get: (tenant: string, name: string) => Promise<string | undefined>;
    set: (tenant: string, name: string, value: string) => Promise<void>;
    delete: (tenant: string, name: string) => Promise<void>;
  } | null,
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: (...args: any[]) => unknown) => (...args: any[]) =>
    action(
      { user_id: authContext.userId, user_type: authContext.userType },
      { tenant: authContext.tenant },
      ...args,
    ),
  getSession: vi.fn(async () => null),
  AuthenticationError: class AuthenticationError extends Error {},
}));

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: vi.fn(async () => true),
}));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishWorkflowEvent: vi.fn(async (event: any) => {
    publishedWorkflowEvents.push(event);
    return { published: true };
  }),
}));

vi.mock('@alga-psa/core/secrets', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/core/secrets')>();
  return {
    ...actual,
    getSecretProviderInstance: async () => ({
      getAppSecret: async () => undefined,
      getTenantSecret: async (tenant: string, name: string) =>
        activeSecretStore.current?.get(tenant, name),
      setTenantSecret: async (tenant: string, name: string, value: string) => {
        await activeSecretStore.current?.set(tenant, name, value);
      },
      deleteTenantSecret: async (tenant: string, name: string) => {
        await activeSecretStore.current?.delete(tenant, name);
      },
    }),
  };
});

vi.mock('@enterprise/lib/payments', () => ({
  AutopayService: {
    startInvoiceAutopay: (...args: [string, string]) => eePaymentSpies.startInvoiceAutopay(...args),
    chargeInvoiceNow: (...args: [string, string]) => eePaymentSpies.chargeInvoiceNow(...args),
    signalInvoiceSettled: (...args: [string, string]) => eePaymentSpies.signalInvoiceSettled(...args),
  },
  SavedPaymentMethodService: undefined,
  PaymentService: {
    create: async () => ({
      hasEnabledProvider: () => eePaymentSpies.hasEnabledProvider(),
    }),
  },
}));

import {
  ALGAPAY_FEATURE_FLAG,
  ALGAPAY_OPERATION_PAYMENT_REQUEST_PUBLISH,
  AlgaPayConnectionService,
  AlgaPaySyncEngine,
  algaPayCredentialsSecretName,
  createAlgaPayExternalReferenceResolver,
  createAlgaPaySyncHandlerRegistry,
  createKnexAlgaPayConnectionStore,
  createKnexAlgaPaySyncStore,
  getAlgaPaySyncObservabilityFromKnex,
  lookupAlgaPayInvoiceHostedLink,
  registerAlgaPayDelegationMutationHandlers,
  registerAlgaPayMoneyPostingHandlers,
  registerAlgaPayPublishHandlers,
  type AlgaPaySecretStore,
  type AlgaPayServerConfig,
} from '@alga-psa/billing/services/algapay';
import {
  chargeInvoiceWithAutopayNow,
  startInvoiceAutopay,
} from '@alga-psa/billing/services/autopayBridge';
import {
  isEnterpriseBuild,
  loadEnterprisePaymentsModule,
} from '@alga-psa/billing/services/enterprisePaymentsBridge';
import {
  ownerPermitsDirectAutopay,
  resolveInvoiceCollectionOwner,
} from '@alga-psa/billing/services/invoiceCollectionOwner';
import { withdrawAlgaPayInvoiceDelegationAction } from '@alga-psa/billing/actions/algapayDelegationActions';
import { getInvoiceEmailLinkContext } from '@alga-psa/billing/actions/invoiceEmailLinkContext';
import { finalizeInvoiceWithKnex } from '@alga-psa/billing/actions/invoiceModification';
import { recordManualInvoicePayment } from '@alga-psa/billing/actions/invoicePaymentActions';
import { algapaySyncHandler } from '../../lib/jobs/handlers/algapaySyncHandler';
import { getSecret } from '../../lib/utils/getSecret';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { describeWithDb } from '../../../test-utils/requireDb';
import { readAlgaPayPollHandle } from '../../../test-utils/algapay';
import { createClient, createTenant, createUser } from '../../../test-utils/testDataFactory';

/**
 * Two-Edition Connected Sandbox Certification (plan pl-9b55ce36, Slice S15, test T009).
 *
 * Proves against real migrated PostgreSQL and the deterministic S1 AlgaPay sandbox simulator
 * (`@alga-psa/emulator-algapay`):
 *  1. Contract-version pinning (`ALGAPAY_CONTRACT_VERSION === 'v1'`, `ALGAPAY_SCHEMA_VERSION === '1.0'`,
 *     `/v1` endpoints, and event `schema_version`).
 *  2. Pro (EE, CE+EE merged migrations, `EDITION='ee'`):
 *     - Activate connection -> establish direct Stripe + offline billing paths alongside AlgaPay.
 *     - Publish eligible invoices A and B -> start in-flight guest payment on A.
 *     - Stop new delegation (`alga-pay` OFF) -> subsequent finalized invoice C creates 0 delegations/outbox rows.
 *     - Drain in-flight settlement for A via `algapaySyncHandler` while `alga-pay` is OFF -> 1 gross AR
 *       allocation + 1 separate fee record, cursor advances, repeat sync is idempotent.
 *     - Withdraw open uncollected invoice B and safely revoke connection -> all audit/financial history preserved.
 *     - Direct Stripe (`autopayBridge` -> EE `AutopayService`) and offline invoicing keep working after rollback.
 *  3. Essentials (CE, CE-only migrations excluding `ee/server/migrations`, `EDITION='community'`,
 *     no public PSA origin, zero EE runtime):
 *     - Activate -> publish with revocable `hosted_url` without public origin -> start in-flight payment
 *       -> stop new delegation (`alga-pay` OFF) -> drain settlement via `algapaySyncHandler` -> revoke
 *       -> verify preserved audit history, uninterrupted offline invoicing, absent EE tables, and
 *       inert `autopayBridge` / `loadEnterprisePaymentsModule() === null`.
 *  4. Static import-boundary check proving shared AlgaPay runtime files contain zero runtime imports
 *     from `ee/`, `@ee/`, `@enterprise/`, or `@alga-psa/ee`.
 *
 * Run:
 *   DB_PORT=5432 TEST_DB_PORT=5432 REQUIRE_DB=1 \
 *     npx vitest run --root server src/test/integration/algapayTwoEditionSandboxCertification.integration.test.ts
 */

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const serverRoot = path.resolve(__dirname, '../../..');
const repoRoot = path.resolve(serverRoot, '..');

wireLocalTestDbEnv();
const describeDb = await describeWithDb();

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

function memorySecrets() {
  const data = new Map<string, string>();
  const store: AlgaPaySecretStore = {
    get: async (t, n) => data.get(`${t}/${n}`),
    set: async (t, n, v) => void data.set(`${t}/${n}`, v),
    delete: async (t, n) => void data.delete(`${t}/${n}`),
  };
  return { store, data };
}

function createMergedEeMigrationsDir(): string {
  const ceDir = path.resolve(serverRoot, 'migrations');
  const eeDir = path.resolve(repoRoot, 'ee', 'server', 'migrations');
  // Place directly under server/ so relative requires (../src, server/node_modules) resolve identically to server/scripts/run-ee-migrations.js.
  const mergedDir = path.join(serverRoot, `.t009-ee-migrations-${process.pid}-${randomUUID().slice(0, 8)}`);
  fs.mkdirSync(mergedDir, { recursive: true });
  fs.cpSync(ceDir, mergedDir, { recursive: true, force: true });
  fs.cpSync(eeDir, mergedDir, { recursive: true, force: true });
  return mergedDir;
}

async function dropScratchDatabase(dbName: string): Promise<void> {
  const admin = knex({
    client: 'pg',
    connection: {
      host: process.env.DB_HOST || '127.0.0.1',
      port: Number(process.env.DB_PORT || 5432),
      user: process.env.DB_USER_ADMIN || 'postgres',
      password: await getSecret('postgres_password', 'DB_PASSWORD_ADMIN', 'postpass123'),
      database: 'postgres',
    },
  });
  try {
    await admin.raw(
      'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ? AND pid <> pg_backend_pid()',
      [dbName],
    );
    await admin.raw(`DROP DATABASE IF EXISTS "${dbName}"`);
  } finally {
    await admin.destroy().catch(() => undefined);
  }
}

function collectRuntimeFiles(relTargets: string[]): string[] {
  const results: string[] = [];
  const walk = (absPath: string) => {
    const stat = fs.statSync(absPath);
    if (stat.isDirectory()) {
      for (const entry of fs.readdirSync(absPath, { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '__tests__') continue;
        walk(path.join(absPath, entry.name));
      }
      return;
    }
    if (!/\.(ts|tsx|js|mjs|cjs)$/.test(absPath)) return;
    if (/\.(test|spec)\.(ts|tsx|js|mjs|cjs)$/.test(absPath)) return;
    results.push(path.relative(repoRoot, absPath).split(path.sep).join('/'));
  };

  for (const target of relTargets) {
    if (target.endsWith('*')) {
      const dir = path.dirname(path.resolve(repoRoot, target));
      const prefix = path.basename(target).slice(0, -1);
      for (const entry of fs.readdirSync(dir)) {
        if (entry.startsWith(prefix)) {
          walk(path.join(dir, entry));
        }
      }
    } else {
      walk(path.resolve(repoRoot, target));
    }
  }
  return Array.from(new Set(results)).sort();
}

describe('AlgaPay T009 static contract pinning and zero-EE runtime import boundary', () => {
  it('pins the AlgaPay v1 / 1.0 contract constants', () => {
    expect(ALGAPAY_CONTRACT_VERSION).toBe('v1');
    expect(ALGAPAY_SCHEMA_VERSION).toBe('1.0');
    expect(ALGAPAY_SUPPORTED_FINANCIAL_SCHEMA_VERSIONS).toContain('1.0');
  });

  it('contains zero runtime imports from ee/, @ee/, @enterprise/, or @alga-psa/ee across all shared AlgaPay runtime files', () => {
    const files = collectRuntimeFiles([
      'packages/billing/src/services/algapay',
      'packages/billing/src/actions/algapay*',
      'packages/clients/src/actions/algapay*',
      'packages/clients/src/lib/algapayProfileHelper.ts',
      'packages/client-portal/src/actions/client-portal-actions/clientAlgaPayActions.ts',
      'server/src/lib/jobs/handlers/algapaySyncHandler.ts',
      'packages/db/src/lib/algapayPersistence.ts',
      'shared/lib/algapay',
    ]);

    expect(files.length).toBeGreaterThanOrEqual(30);

    const forbiddenImport =
      /(?:^|\n)\s*(?:import\s+(?!type\b)[\s\S]*?\bfrom\s*|export\s+(?!type\b)[\s\S]*?\bfrom\s*|import\s*\(|require\s*\()\s*['"]([^'"]*(?:@enterprise\/|@ee\/|@alga-psa\/ee|(?:^|\/)ee\/)[^'"]*)['"]/g;

    const violations: Array<{ file: string; specifier: string }> = [];
    for (const relPath of files) {
      const src = fs.readFileSync(path.resolve(repoRoot, relPath), 'utf8');
      for (const match of src.matchAll(forbiddenImport)) {
        violations.push({ file: relPath, specifier: match[1] });
      }
    }

    expect(violations).toEqual([]);
  });
});

describeDb('AlgaPay T009 — two-edition connected sandbox certification (Pro EE + Essentials CE)', () => {
  let host: EmulatorHost;
  let controlUrl: string;
  let apiBaseUrl: string;

  let proDb: Knex;
  let ceDb: Knex;
  const proDbName = `algapay_t009_pro_${randomUUID().replaceAll('-', '')}`;
  const ceDbName = `algapay_t009_ce_${randomUUID().replaceAll('-', '')}`;
  let mergedEeMigrationsDir: string | null = null;

  async function control<T = any>(controlPath: string, body: unknown = {}): Promise<T> {
    const res = await fetch(`${controlUrl}/control/${controlPath}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const json = (await res.json()) as { ok: boolean; result?: T; error?: string };
    if (!json.ok) throw new Error(`control ${controlPath}: ${json.error}`);
    return json.result as T;
  }

  async function stateView<T = any>(name: string): Promise<T> {
    const res = await fetch(`${controlUrl}/control/algapay/state/${name}`);
    const json = (await res.json()) as { ok: boolean; data?: T; result?: T; error?: string };
    if (!json.ok) throw new Error(`state ${name}: ${json.error}`);
    return (json.data ?? json.result) as T;
  }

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

  function makeEditionHarness(targetDb: Knex, config: AlgaPayServerConfig) {
    const secrets = memorySecrets();
    activeSecretStore.current = secrets.store;
    const syncStore = createKnexAlgaPaySyncStore(targetDb, () => host.clock.now());
    const connService = new AlgaPayConnectionService({
      store: createKnexAlgaPayConnectionStore(targetDb, () => host.clock.now()),
      secrets: secrets.store,
      config,
      clock: () => host.clock.now(),
      clientFactory: makeClientFactory(),
    });
    const registry = registerAlgaPayMoneyPostingHandlers(
      registerAlgaPayDelegationMutationHandlers(
        registerAlgaPayPublishHandlers(createAlgaPaySyncHandlerRegistry()),
      ),
    );
    const engine = new AlgaPaySyncEngine({
      store: syncStore,
      secrets: secrets.store,
      config,
      registry,
      clock: () => host.clock.now(),
      rng: () => 0.5,
      clientFactory: makeClientFactory(),
      externalReferenceResolver: createAlgaPayExternalReferenceResolver(config),
      outboxPolicy: {
        baseDelayMs: 1_000,
        maxDelayMs: 30_000,
        jitterRatio: 0,
        leaseDurationMs: 60_000,
      },
    });
    return { secrets, syncStore, connService, engine };
  }

  async function connectTenant(
    targetDb: Knex,
    connService: AlgaPayConnectionService,
    secrets: ReturnType<typeof memorySecrets>,
    tenant: string,
    merchantId: string,
  ): Promise<{ connectionId: string; remoteConnectionId: string }> {
    const started = await connService.start(tenant);
    const connectionId = started.view.connectionId;
    const handle = await readAlgaPayPollHandle(secrets.store, tenant, connectionId);
    expect(handle).toBeTruthy();

    await control('algapay/actions/approve-onboarding', {
      pollHandle: handle,
      merchant: {
        merchant_id: merchantId,
        display_name: `Sandbox Merchant ${merchantId}`,
        country: 'US',
        supported_currencies: ['USD'],
      },
      enabledCapabilities: {
        ach_debit: true,
        card: true,
        autopay: true,
        delegated_delivery: true,
        pdf_transfer: false,
        refunds: true,
      },
    });

    const connected = await connService.poll(tenant, connectionId);
    expect(connected.status).toBe('ready');
    expect(connected.feeSchedule).not.toBeNull();
    expect(connected.terms?.termsId).toBeTruthy();

    const refreshed = await connService.refreshState(tenant, connectionId);
    expect(refreshed.status).toBe('ready');

    const row = await targetDb('algapay_connections')
      .where({ tenant, connection_id: connectionId })
      .first();
    return {
      connectionId,
      remoteConnectionId: row.capabilities.remote_connection_id as string,
    };
  }

  async function seedBillingProfile(
    targetDb: Knex,
    tenant: string,
    clientId: string,
    opts: {
      name: string;
      isDefault?: boolean;
      preferredPaymentMethod?: string | null;
      algapayPreferences?: AlgapayPreferencesJson | null;
    },
  ): Promise<string> {
    const billingProfileId = randomUUID();
    await targetDb('client_billing_profiles').insert({
      tenant,
      billing_profile_id: billingProfileId,
      client_id: clientId,
      name: opts.name,
      is_default: opts.isDefault ?? false,
      is_system_managed_default: false,
      is_active: true,
      bills_separately: false,
      preferred_payment_method: opts.preferredPaymentMethod ?? null,
      algapay_preferences: opts.algapayPreferences
        ? JSON.stringify(opts.algapayPreferences)
        : null,
    });
    return billingProfileId;
  }

  async function seedDraftInvoice(
    targetDb: Knex,
    tenant: string,
    clientId: string,
    opts: {
      billingProfileId?: string | null;
      totalAmount: number;
      paymentMethod?: string | null;
      algapayPreferences?: AlgapayPreferencesJson | null;
      invoiceNumberPrefix?: string;
    },
  ): Promise<{ invoiceId: string; invoiceNumber: string }> {
    const invoiceId = randomUUID();
    const invoiceNumber = `${opts.invoiceNumberPrefix ?? 'INV'}-${invoiceId.slice(0, 8).toUpperCase()}`;
    await targetDb('invoices').insert({
      tenant,
      invoice_id: invoiceId,
      invoice_number: invoiceNumber,
      invoice_date: host.clock.now(),
      due_date: new Date(host.clock.now().getTime() + 14 * 24 * 60 * 60 * 1000),
      subtotal: opts.totalAmount,
      tax: 0,
      total_amount: opts.totalAmount,
      credit_applied: 0,
      status: 'draft',
      finalized_at: null,
      is_manual: false,
      is_prepayment: false,
      invoice_type: 'standard',
      client_id: clientId,
      billing_profile_id: opts.billingProfileId ?? null,
      currency_code: 'USD',
      tax_source: 'internal',
      payment_method: opts.paymentMethod ?? null,
      algapay_preferences: opts.algapayPreferences
        ? JSON.stringify(opts.algapayPreferences)
        : null,
    });
    await targetDb('invoice_charges').insert({
      tenant,
      invoice_id: invoiceId,
      description: `Managed services ${invoiceNumber}`,
      quantity: 1,
      unit_price: opts.totalAmount,
      total_price: opts.totalAmount,
      net_amount: opts.totalAmount,
      tax_rate: 0,
      is_manual: true,
    });
    return { invoiceId, invoiceNumber };
  }

  async function tableExists(targetDb: Knex, tableName: string): Promise<boolean> {
    const res = await targetDb.raw('SELECT to_regclass(?) IS NOT NULL AS exists', [
      `public.${tableName}`,
    ]);
    return Boolean(res.rows?.[0]?.exists);
  }

  beforeAll(async () => {
    mergedEeMigrationsDir = createMergedEeMigrationsDir();
    const ceMigrationsDir = path.resolve(serverRoot, 'migrations');

    proDb = await createTestDbConnection({
      databaseName: proDbName,
      migrationsDir: mergedEeMigrationsDir,
      runSeeds: false,
    });
    ceDb = await createTestDbConnection({
      databaseName: ceDbName,
      migrationsDir: ceMigrationsDir,
      runSeeds: false,
    });

    host = new EmulatorHost({
      emulators: [algapay],
      controlPort: 0,
      ports: { algapay: 0 },
      seed: 909,
    });
    const started = await host.start();
    controlUrl = `http://127.0.0.1:${started.controlPort}`;
    apiBaseUrl = `http://127.0.0.1:${started.ports.algapay}/${ALGAPAY_CONTRACT_VERSION}`;
  }, 240_000);

  beforeEach(() => {
    host.clock.resetOffset();
    featureFlags.clearCache();
    publishedWorkflowEvents.length = 0;
    eePaymentSpies.startInvoiceAutopay.mockClear();
    eePaymentSpies.chargeInvoiceNow.mockClear();
    eePaymentSpies.signalInvoiceSettled.mockClear();
    eePaymentSpies.hasEnabledProvider.mockClear();
  });

  afterAll(async () => {
    featureFlags.clearOverride(ALGAPAY_FEATURE_FLAG);
    featureFlags.clearCache();
    await destroyTenantConnection().catch(() => undefined);
    restoreEnv();
    await host?.stop().catch(() => undefined);
    await proDb?.destroy().catch(() => undefined);
    await ceDb?.destroy().catch(() => undefined);
    await dropScratchDatabase(proDbName).catch(() => undefined);
    await dropScratchDatabase(ceDbName).catch(() => undefined);
    if (mergedEeMigrationsDir) {
      fs.rmSync(mergedEeMigrationsDir, { recursive: true, force: true });
    }
  });

  it('Pro (EE) connected sandbox journey: publish, stop delegation, drain in-flight settlement, withdraw open request, revoke safely, preserve audit history, and keep direct Stripe + offline invoicing working', async () => {
    // 1. Confirm Pro database has real CE+EE schema (EE payment/autopay tables present)
    expect(await tableExists(proDb, 'billing_profile_autopay')).toBe(true);
    expect(await tableExists(proDb, 'invoice_autopay_attempts')).toBe(true);
    expect(await tableExists(proDb, 'invoice_payment_links')).toBe(true);
    expect(await tableExists(proDb, 'algapay_connections')).toBe(true);

    const proConfig: AlgaPayServerConfig = {
      environment: 'sandbox',
      installationId: 't009-pro-ee-installation',
      baseUrl: apiBaseUrl,
    };

    setEnv('EDITION', 'ee');
    setEnv('NEXT_PUBLIC_EDITION', 'enterprise');
    setEnv('ALGAPAY_ENVIRONMENT', proConfig.environment);
    setEnv('ALGAPAY_INSTALLATION_ID', proConfig.installationId);
    setEnv('ALGAPAY_BASE_URL', apiBaseUrl);
    setEnv('DB_NAME_SERVER', proDbName);
    await destroyTenantConnection();

    expect(isEnterpriseBuild()).toBe(true);
    expect(apiBaseUrl.endsWith(`/${ALGAPAY_CONTRACT_VERSION}`)).toBe(true);

    const tenant = await createTenant(proDb, 't009-pro-sandbox');
    const staffUserId = await createUser(proDb, tenant, {
      email: 'finance-pro@example.test',
      first_name: 'Pro',
      last_name: 'Finance Admin',
      user_type: 'internal',
    });
    authContext.tenant = tenant;
    authContext.userId = staffUserId;
    authContext.userType = 'internal';

    const { secrets, connService, engine } = makeEditionHarness(proDb, proConfig);
    const { connectionId, remoteConnectionId } = await connectTenant(
      proDb,
      connService,
      secrets,
      tenant,
      'merch_t009_pro',
    );

    const clientId = await createClient(proDb, tenant, 'Pro Sandbox Client');
    const profileAlgaPay = await seedBillingProfile(proDb, tenant, clientId, {
      name: 'AlgaPay Profile',
      isDefault: true,
      algapayPreferences: { enabled: true },
    });
    const profileDirect = await seedBillingProfile(proDb, tenant, clientId, {
      name: 'Legacy Direct Stripe Profile',
      isDefault: false,
      algapayPreferences: { enabled: true },
    });
    const profileOffline = await seedBillingProfile(proDb, tenant, clientId, {
      name: 'Offline Check Profile',
      isDefault: false,
      preferredPaymentMethod: 'check',
    });

    // Seed pre-existing EE direct Stripe autopay mandate on profileDirect
    await proDb('billing_profile_autopay').insert({
      tenant,
      billing_profile_id: profileDirect,
      client_id: clientId,
      is_enabled: true,
    });

    const syncEnv = {
      ALGAPAY_ENVIRONMENT: proConfig.environment,
      ALGAPAY_INSTALLATION_ID: proConfig.installationId,
      ALGAPAY_BASE_URL: apiBaseUrl,
    };

    const runProSync = () =>
      algapaySyncHandler(
        { tenantId: tenant },
        { env: syncEnv, createEngine: async () => engine },
      );

    // 2. With `alga-pay` ON, establish direct Stripe + offline invoices alongside AlgaPay invoices
    featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, true);

    const directInvoice = await seedDraftInvoice(proDb, tenant, clientId, {
      billingProfileId: profileDirect,
      totalAmount: 15_000,
      invoiceNumberPrefix: 'DIR',
    });
    await finalizeInvoiceWithKnex(directInvoice.invoiceId, proDb, tenant, staffUserId, {
      internalValidation: true,
    });
    expect(
      await proDb('algapay_invoice_delegations').where({ tenant, invoice_id: directInvoice.invoiceId }),
    ).toHaveLength(0);

    const directOwner = await resolveInvoiceCollectionOwner({
      tenantId: tenant,
      invoiceId: directInvoice.invoiceId,
      purpose: 'autopay',
      knex: proDb,
    });
    expect(directOwner.owner).toBe('direct');
    expect(ownerPermitsDirectAutopay(directOwner.owner)).toBe(true);
    await startInvoiceAutopay(proDb, tenant, directInvoice.invoiceId);
    expect(eePaymentSpies.startInvoiceAutopay).toHaveBeenCalledWith(tenant, directInvoice.invoiceId);

    const offlineInvoice1 = await seedDraftInvoice(proDb, tenant, clientId, {
      billingProfileId: profileOffline,
      totalAmount: 9_500,
      paymentMethod: 'check',
      invoiceNumberPrefix: 'CHK',
    });
    await finalizeInvoiceWithKnex(offlineInvoice1.invoiceId, proDb, tenant, staffUserId, {
      internalValidation: true,
    });
    expect(
      await proDb('algapay_invoice_delegations').where({ tenant, invoice_id: offlineInvoice1.invoiceId }),
    ).toHaveLength(0);
    const offlinePay1 = await recordManualInvoicePayment({
      invoiceId: offlineInvoice1.invoiceId,
      amount: 9_500,
      method: 'check',
      referenceNumber: 'CHK-1001',
    });
    expect(offlinePay1).toMatchObject({ success: true, newStatus: 'paid', balanceDue: 0 });

    // 3. Finalize eligible AlgaPay invoices A and B and publish to simulator
    const invoiceA = await seedDraftInvoice(proDb, tenant, clientId, {
      billingProfileId: profileAlgaPay,
      totalAmount: 34_500,
      invoiceNumberPrefix: 'APA',
    });
    const invoiceB = await seedDraftInvoice(proDb, tenant, clientId, {
      billingProfileId: profileAlgaPay,
      totalAmount: 18_000,
      invoiceNumberPrefix: 'APB',
    });

    await finalizeInvoiceWithKnex(invoiceA.invoiceId, proDb, tenant, staffUserId, {
      internalValidation: true,
    });
    await finalizeInvoiceWithKnex(invoiceB.invoiceId, proDb, tenant, staffUserId, {
      internalValidation: true,
    });

    const delABefore = await proDb('algapay_invoice_delegations')
      .where({ tenant, invoice_id: invoiceA.invoiceId })
      .first();
    const delBBefore = await proDb('algapay_invoice_delegations')
      .where({ tenant, invoice_id: invoiceB.invoiceId })
      .first();
    expect(delABefore?.state).toBe('pending');
    expect(delBBefore?.state).toBe('pending');

    // Exclusive ownership: direct Stripe scheduler never touches AlgaPay-delegated invoice A
    eePaymentSpies.startInvoiceAutopay.mockClear();
    await startInvoiceAutopay(proDb, tenant, invoiceA.invoiceId);
    expect(eePaymentSpies.startInvoiceAutopay).not.toHaveBeenCalled();

    const publishSync = await runProSync();
    expect(publishSync).toEqual({
      tenantId: tenant,
      skipped: false,
      connectionsProcessed: 1,
      connectionsFailed: 0,
    });

    const delAPublished = await proDb('algapay_invoice_delegations')
      .where({ tenant, invoice_id: invoiceA.invoiceId })
      .first();
    const delBPublished = await proDb('algapay_invoice_delegations')
      .where({ tenant, invoice_id: invoiceB.invoiceId })
      .first();
    expect(delAPublished.state).toBe('open');
    expect(delBPublished.state).toBe('open');
    expect(HostedUrlSchema.safeParse(delAPublished.hosted_url).success).toBe(true);
    expect(HostedUrlSchema.safeParse(delBPublished.hosted_url).success).toBe(true);
    expect(delAPublished.remote_request_id).toBeTruthy();
    expect(delBPublished.remote_request_id).toBeTruthy();

    // Start in-flight guest payment on invoice A (`payment.processing`)
    const checkoutA = await control<{ attempt: { attempt_id: string }; payment: { payment_id: string } }>(
      'algapay/actions/start-guest-checkout',
      {
        connectionId: remoteConnectionId,
        requestId: delAPublished.remote_request_id,
        method: 'card',
      },
    );
    await runProSync();

    const remoteRequestsBeforeStop = await stateView<Array<PaymentRequest & { connection_id: string }>>('payment-requests');
    const proRemoteRequestsBeforeStop = remoteRequestsBeforeStop.filter(
      (r) => r.connection_id === remoteConnectionId,
    );
    expect(proRemoteRequestsBeforeStop).toHaveLength(2);

    // 4. Initiate rollback: flip `alga-pay` OFF -> stop new delegations
    featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);

    const invoiceC = await seedDraftInvoice(proDb, tenant, clientId, {
      billingProfileId: profileAlgaPay,
      totalAmount: 22_000,
      invoiceNumberPrefix: 'APC',
    });
    await finalizeInvoiceWithKnex(invoiceC.invoiceId, proDb, tenant, staffUserId, {
      internalValidation: true,
    });

    expect(
      await proDb('algapay_invoice_delegations').where({ tenant, invoice_id: invoiceC.invoiceId }),
    ).toHaveLength(0);
    const publishCommandsAfterStop = await proDb('algapay_command_outbox').where({
      tenant,
      operation: ALGAPAY_OPERATION_PAYMENT_REQUEST_PUBLISH,
    });
    expect(publishCommandsAfterStop).toHaveLength(2);

    // Staff withdrawal action refuses while `alga-pay` is OFF (matches runbook flag-gate matrix)
    const withdrawWhileOff = await withdrawAlgaPayInvoiceDelegationAction({
      invoiceId: invoiceB.invoiceId,
      reason: 'Rollback drain withdrawal',
    });
    expect(withdrawWhileOff).toMatchObject({ actionError: expect.any(String) });

    // 5. Complete invoice A's in-flight payment and drain via `algapaySyncHandler` WHILE `alga-pay` IS OFF
    const completedA = await control<{ payment: { payment_id: string; amount: number; fee_amount: number } }>(
      'algapay/actions/complete-collection-attempt',
      {
        connectionId: remoteConnectionId,
        attemptId: checkoutA.attempt.attempt_id,
      },
    );
    expect(completedA.payment.amount).toBe(34_500);
    expect(completedA.payment.fee_amount).toBeGreaterThan(0);

    const drainSync = await runProSync();
    expect(drainSync).toEqual({
      tenantId: tenant,
      skipped: false,
      connectionsProcessed: 1,
      connectionsFailed: 0,
    });

    const invAAfterDrain = await proDb('invoices')
      .where({ tenant, invoice_id: invoiceA.invoiceId })
      .first();
    expect(invAAfterDrain.status).toBe('paid');

    const paymentsA = await proDb('invoice_payments').where({
      tenant,
      invoice_id: invoiceA.invoiceId,
    });
    expect(paymentsA).toHaveLength(1);
    expect(Number(paymentsA[0].amount)).toBe(34_500);

    const feesA = await proDb('algapay_fee_records').where({
      tenant,
      invoice_id: invoiceA.invoiceId,
    });
    expect(feesA).toHaveLength(1);
    expect(Number(feesA[0].amount_minor)).toBe(completedA.payment.fee_amount);

    const cursorAfterDrain = await proDb('algapay_event_cursors')
      .where({ tenant, connection_id: connectionId })
      .first();
    expect(cursorAfterDrain?.cursor).toBeTruthy();
    expect(Number(cursorAfterDrain?.last_sequence)).toBeGreaterThan(0);

    // Repeat sync while `alga-pay` is OFF must be strictly idempotent (zero duplicate allocations/fees)
    await runProSync();
    expect(
      await proDb('invoice_payments').where({ tenant, invoice_id: invoiceA.invoiceId }),
    ).toHaveLength(1);
    expect(
      await proDb('algapay_fee_records').where({ tenant, invoice_id: invoiceA.invoiceId }),
    ).toHaveLength(1);

    // Verify all ingested events carried pinned v1 contract schema_version "1.0"
    const inboxRowsPro = await proDb('algapay_event_inbox').where({
      tenant,
      connection_id: connectionId,
    });
    expect(inboxRowsPro.length).toBeGreaterThanOrEqual(2);
    for (const row of inboxRowsPro) {
      expect(Number(row.schema_version)).toBe(100);
      expect(row.payload?._schema_version).toBe(ALGAPAY_SCHEMA_VERSION);
    }

    // 6. Controlled drain: re-enable `alga-pay` briefly for staff withdrawal of open invoice B, dispatch, then revoke
    featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, true);
    const withdrawRes = await withdrawAlgaPayInvoiceDelegationAction({
      invoiceId: invoiceB.invoiceId,
      reason: 'Draining open uncollected request before rollback',
    });
    expect(withdrawRes).toHaveProperty('summary');

    await runProSync();
    const delBWithdrawn = await proDb('algapay_invoice_delegations')
      .where({ tenant, invoice_id: invoiceB.invoiceId })
      .first();
    expect(delBWithdrawn.state).toBe('withdrawn');

    const observabilityBeforeRevoke = await getAlgaPaySyncObservabilityFromKnex(proDb, tenant, {
      clock: () => host.clock.now(),
    });
    expect(observabilityBeforeRevoke.totals.pendingCommands).toBe(0);
    expect(observabilityBeforeRevoke.totals.inFlightCommands).toBe(0);
    expect(observabilityBeforeRevoke.totals.stuckConfirmationCount).toBe(0);

    // Safe connection revocation: verified HTTP 200 before secret deletion
    const revokedView = await connService.revoke(
      tenant,
      connectionId,
      'rollback_drain_complete',
    );
    expect(revokedView.status).toBe('disconnected');
    expect(revokedView.remoteRevokePending).toBe(false);
    expect(await secrets.store.get(tenant, algaPayCredentialsSecretName(connectionId))).toBeUndefined();

    // Turn `alga-pay` OFF after revocation completes
    featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);

    // Sync handler now skips cleanly because no active connections remain
    const postRevokeSync = await runProSync();
    expect(postRevokeSync).toEqual({
      tenantId: tenant,
      skipped: true,
      reason: 'no_connections',
      connectionsProcessed: 0,
      connectionsFailed: 0,
    });

    // 7. Verify ALL audit and financial history is preserved after revocation
    const connRowAfter = await proDb('algapay_connections')
      .where({ tenant, connection_id: connectionId })
      .first();
    expect(connRowAfter?.status).toBe('disconnected');
    expect(connRowAfter?.revoked_at).not.toBeNull();
    expect(connRowAfter?.capabilities?.remote_revoke_confirmation?.remote_revoked_at).toBeTruthy();

    expect(await proDb('algapay_merchant_mappings').where({ tenant, connection_id: connectionId })).toHaveLength(1);
    expect(await proDb('algapay_invoice_delegations').where({ tenant })).toHaveLength(2);
    expect(await proDb('algapay_command_outbox').where({ tenant })).toHaveLength(3);
    const inboxRowsAfterRevoke = await proDb('algapay_event_inbox').where({ tenant });
    expect(inboxRowsAfterRevoke.length).toBeGreaterThanOrEqual(inboxRowsPro.length);
    for (const row of inboxRowsAfterRevoke) {
      expect(Number(row.schema_version)).toBe(100);
      expect(row.payload?._schema_version).toBe(ALGAPAY_SCHEMA_VERSION);
    }
    expect(await proDb('invoice_payments').where({ tenant, invoice_id: invoiceA.invoiceId })).toHaveLength(1);
    expect(await proDb('algapay_fee_records').where({ tenant, invoice_id: invoiceA.invoiceId })).toHaveLength(1);
    expect(await proDb('algapay_allocation_identities').where({ tenant })).toHaveLength(1);
    expect(await proDb('algapay_transaction_identities').where({ tenant })).toHaveLength(1);
    const withdrawalAudits = await proDb('audit_logs')
      .where({ tenant, table_name: 'algapay_invoice_delegations', record_id: delBWithdrawn.delegation_id });
    expect(withdrawalAudits.length).toBeGreaterThanOrEqual(1);

    // Simulator never received a request for invoice C
    const remoteRequestsAfter = (
      await stateView<Array<PaymentRequest & { connection_id: string }>>('payment-requests')
    ).filter((r) => r.connection_id === remoteConnectionId);
    expect(remoteRequestsAfter).toHaveLength(2);

    // 8. Verify direct Stripe and offline invoicing keep working cleanly after rollback
    eePaymentSpies.startInvoiceAutopay.mockClear();
    eePaymentSpies.chargeInvoiceNow.mockClear();

    const directInvoiceAfter = await seedDraftInvoice(proDb, tenant, clientId, {
      billingProfileId: profileDirect,
      totalAmount: 19_000,
      invoiceNumberPrefix: 'DIR2',
    });
    await finalizeInvoiceWithKnex(directInvoiceAfter.invoiceId, proDb, tenant, staffUserId, {
      internalValidation: true,
    });
    expect(
      await proDb('algapay_invoice_delegations').where({ tenant, invoice_id: directInvoiceAfter.invoiceId }),
    ).toHaveLength(0);
    await startInvoiceAutopay(proDb, tenant, directInvoiceAfter.invoiceId);
    expect(eePaymentSpies.startInvoiceAutopay).toHaveBeenCalledWith(
      tenant,
      directInvoiceAfter.invoiceId,
    );
    expect(await chargeInvoiceWithAutopayNow(tenant, directInvoiceAfter.invoiceId)).toBe(true);
    expect(eePaymentSpies.chargeInvoiceNow).toHaveBeenCalledWith(
      tenant,
      directInvoiceAfter.invoiceId,
    );
    // Delegated invoice A remains excluded from direct autopay even after connection revoke
    expect(await chargeInvoiceWithAutopayNow(tenant, invoiceA.invoiceId)).toBe(false);

    const offlineInvoiceAfter = await seedDraftInvoice(proDb, tenant, clientId, {
      billingProfileId: profileOffline,
      totalAmount: 11_250,
      paymentMethod: 'bank_transfer',
      invoiceNumberPrefix: 'WIRE',
    });
    await finalizeInvoiceWithKnex(offlineInvoiceAfter.invoiceId, proDb, tenant, staffUserId, {
      internalValidation: true,
    });
    expect(
      await proDb('algapay_invoice_delegations').where({ tenant, invoice_id: offlineInvoiceAfter.invoiceId }),
    ).toHaveLength(0);
    const offlinePayAfter = await recordManualInvoicePayment({
      invoiceId: offlineInvoiceAfter.invoiceId,
      amount: 11_250,
      method: 'bank_transfer',
      referenceNumber: 'WIRE-2002',
    });
    expect(offlinePayAfter).toMatchObject({ success: true, newStatus: 'paid', balanceDue: 0 });
  }, 180_000);

  it('Essentials (CE) connected sandbox journey: CE-only schema, no public origin, stop delegation, drain settlement, preserve audit history, uninterrupted offline invoicing, and zero EE runtime dependency', async () => {
    // 1. Confirm Essentials database is genuine CE-only schema (EE-only tables absent)
    expect(await tableExists(ceDb, 'billing_profile_autopay')).toBe(false);
    expect(await tableExists(ceDb, 'invoice_autopay_attempts')).toBe(false);
    expect(await tableExists(ceDb, 'invoice_payment_links')).toBe(false);
    expect(await tableExists(ceDb, 'algapay_connections')).toBe(true);

    const ceConfig: AlgaPayServerConfig = {
      environment: 'sandbox',
      installationId: 't009-essentials-ce-appliance',
      baseUrl: apiBaseUrl,
    };

    // Outbound-only Essentials (CE) appliance with NO public PSA origin configured
    setEnv('EDITION', 'community');
    setEnv('NEXT_PUBLIC_EDITION', 'community');
    setEnv('NEXTAUTH_URL', undefined);
    setEnv('APPLICATION_URL', undefined);
    setEnv('NEXT_PUBLIC_BASE_URL', undefined);
    setEnv('HOST', undefined);
    setEnv('ALGAPAY_ENVIRONMENT', ceConfig.environment);
    setEnv('ALGAPAY_INSTALLATION_ID', ceConfig.installationId);
    setEnv('ALGAPAY_BASE_URL', apiBaseUrl);
    setEnv('DB_NAME_SERVER', ceDbName);
    await destroyTenantConnection();

    // Prove zero EE runtime module loading in Essentials (CE)
    expect(isEnterpriseBuild()).toBe(false);
    expect(await loadEnterprisePaymentsModule()).toBeNull();

    const tenant = await createTenant(ceDb, 't009-ce-sandbox');
    const staffUserId = await createUser(ceDb, tenant, {
      email: 'finance-ce@example.test',
      first_name: 'Essentials',
      last_name: 'Admin',
      user_type: 'internal',
    });
    authContext.tenant = tenant;
    authContext.userId = staffUserId;
    authContext.userType = 'internal';

    const { secrets, connService, engine } = makeEditionHarness(ceDb, ceConfig);
    const { connectionId, remoteConnectionId } = await connectTenant(
      ceDb,
      connService,
      secrets,
      tenant,
      'merch_t009_ce',
    );

    const clientId = await createClient(ceDb, tenant, 'Essentials Appliance Client');
    const profileAlgaPay = await seedBillingProfile(ceDb, tenant, clientId, {
      name: 'Essentials AlgaPay Profile',
      isDefault: true,
      algapayPreferences: { enabled: true },
    });
    const profileOffline = await seedBillingProfile(ceDb, tenant, clientId, {
      name: 'Essentials Check Profile',
      isDefault: false,
      preferredPaymentMethod: 'check',
    });

    const syncEnv = {
      ALGAPAY_ENVIRONMENT: ceConfig.environment,
      ALGAPAY_INSTALLATION_ID: ceConfig.installationId,
      ALGAPAY_BASE_URL: apiBaseUrl,
    };

    const runCeSync = () =>
      algapaySyncHandler(
        { tenantId: tenant },
        { env: syncEnv, createEngine: async () => engine },
      );

    // 2. Finalize eligible invoice 1 with `alga-pay` ON and publish to simulator
    featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, true);
    const invoice1 = await seedDraftInvoice(ceDb, tenant, clientId, {
      billingProfileId: profileAlgaPay,
      totalAmount: 27_500,
      invoiceNumberPrefix: 'CE1',
    });
    await finalizeInvoiceWithKnex(invoice1.invoiceId, ceDb, tenant, staffUserId, {
      internalValidation: true,
    });

    const publishSync = await runCeSync();
    expect(publishSync).toEqual({
      tenantId: tenant,
      skipped: false,
      connectionsProcessed: 1,
      connectionsFailed: 0,
    });

    // Verify revocable hosted_url resolves cleanly with NO public PSA origin configured
    const hostedLink = await lookupAlgaPayInvoiceHostedLink(tenant, invoice1.invoiceId, ceDb, {
      now: host.clock.now(),
    });
    expect(hostedLink.status).toBe('ready');
    if (hostedLink.status !== 'ready') throw new Error('Expected ready hosted link on CE');
    expect(HostedUrlSchema.safeParse(hostedLink.url).success).toBe(true);

    const emailCtx = await getInvoiceEmailLinkContext(
      tenant,
      {
        invoice_id: invoice1.invoiceId,
        status: 'sent',
        finalized_at: host.clock.now(),
        total_amount: 27_500,
        credit_applied: 0,
      },
      { knex: ceDb },
    );
    expect(emailCtx.paymentUrl).toBe(hostedLink.url);

    const del1Published = await ceDb('algapay_invoice_delegations')
      .where({ tenant, invoice_id: invoice1.invoiceId })
      .first();
    expect(del1Published.remote_request_id).toBeTruthy();

    // 3. Start in-flight guest checkout on invoice 1
    const checkout1 = await control<{ attempt: { attempt_id: string } }>(
      'algapay/actions/start-guest-checkout',
      {
        connectionId: remoteConnectionId,
        requestId: del1Published.remote_request_id,
        method: 'ach_debit',
      },
    );
    await runCeSync();

    // 4. Flip `alga-pay` OFF -> stop new delegation on Essentials
    featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);

    const invoice2 = await seedDraftInvoice(ceDb, tenant, clientId, {
      billingProfileId: profileAlgaPay,
      totalAmount: 14_000,
      invoiceNumberPrefix: 'CE2',
    });
    await finalizeInvoiceWithKnex(invoice2.invoiceId, ceDb, tenant, staffUserId, {
      internalValidation: true,
    });
    expect(
      await ceDb('algapay_invoice_delegations').where({ tenant, invoice_id: invoice2.invoiceId }),
    ).toHaveLength(0);
    expect(
      await ceDb('algapay_command_outbox').where({
        tenant,
        operation: ALGAPAY_OPERATION_PAYMENT_REQUEST_PUBLISH,
      }),
    ).toHaveLength(1);

    // 5. Complete in-flight ACH settlement in simulator and drain via `algapaySyncHandler` while `alga-pay` is OFF
    const completed1 = await control<{ payment: { amount: number; fee_amount: number } }>(
      'algapay/actions/complete-collection-attempt',
      {
        connectionId: remoteConnectionId,
        attemptId: checkout1.attempt.attempt_id,
      },
    );
    expect(completed1.payment.amount).toBe(27_500);
    expect(completed1.payment.fee_amount).toBeGreaterThan(0);

    const drainSync = await runCeSync();
    expect(drainSync).toEqual({
      tenantId: tenant,
      skipped: false,
      connectionsProcessed: 1,
      connectionsFailed: 0,
    });

    const inv1After = await ceDb('invoices')
      .where({ tenant, invoice_id: invoice1.invoiceId })
      .first();
    expect(inv1After.status).toBe('paid');

    const payments1 = await ceDb('invoice_payments').where({
      tenant,
      invoice_id: invoice1.invoiceId,
    });
    expect(payments1).toHaveLength(1);
    expect(Number(payments1[0].amount)).toBe(27_500);

    const fees1 = await ceDb('algapay_fee_records').where({
      tenant,
      invoice_id: invoice1.invoiceId,
    });
    expect(fees1).toHaveLength(1);
    expect(Number(fees1[0].amount_minor)).toBe(completed1.payment.fee_amount);

    // Verify repeat sync is idempotent and every event conforms to pinned v1 schema_version "1.0"
    await runCeSync();
    expect(
      await ceDb('invoice_payments').where({ tenant, invoice_id: invoice1.invoiceId }),
    ).toHaveLength(1);
    const inboxRowsCe = await ceDb('algapay_event_inbox').where({
      tenant,
      connection_id: connectionId,
    });
    expect(inboxRowsCe.length).toBeGreaterThanOrEqual(2);
    for (const row of inboxRowsCe) {
      expect(Number(row.schema_version)).toBe(100);
      expect(row.payload?._schema_version).toBe(ALGAPAY_SCHEMA_VERSION);
    }

    // 6. Revoke connection cleanly after drain and verify all audit history is preserved
    const revokedCe = await connService.revoke(tenant, connectionId, 'ce_rollback_drain');
    expect(revokedCe.status).toBe('disconnected');
    expect(revokedCe.remoteRevokePending).toBe(false);
    expect(await secrets.store.get(tenant, algaPayCredentialsSecretName(connectionId))).toBeUndefined();

    expect(await ceDb('algapay_connections').where({ tenant, connection_id: connectionId })).toHaveLength(1);
    expect(await ceDb('algapay_invoice_delegations').where({ tenant })).toHaveLength(1);
    expect(await ceDb('algapay_command_outbox').where({ tenant })).toHaveLength(1);
    expect(await ceDb('algapay_event_inbox').where({ tenant })).toHaveLength(inboxRowsCe.length);
    expect(await ceDb('invoice_payments').where({ tenant, invoice_id: invoice1.invoiceId })).toHaveLength(1);
    expect(await ceDb('algapay_fee_records').where({ tenant, invoice_id: invoice1.invoiceId })).toHaveLength(1);

    // 7. Verify offline invoicing continues working on Essentials after rollback
    const ceOfflineInvoice = await seedDraftInvoice(ceDb, tenant, clientId, {
      billingProfileId: profileOffline,
      totalAmount: 8_400,
      paymentMethod: 'check',
      invoiceNumberPrefix: 'CECHK',
    });
    await finalizeInvoiceWithKnex(ceOfflineInvoice.invoiceId, ceDb, tenant, staffUserId, {
      internalValidation: true,
    });
    expect(
      await ceDb('algapay_invoice_delegations').where({ tenant, invoice_id: ceOfflineInvoice.invoiceId }),
    ).toHaveLength(0);
    const ceOfflinePay = await recordManualInvoicePayment({
      invoiceId: ceOfflineInvoice.invoiceId,
      amount: 8_400,
      method: 'check',
      referenceNumber: 'CE-CHK-501',
    });
    expect(ceOfflinePay).toMatchObject({ success: true, newStatus: 'paid', balanceDue: 0 });

    // 8. Verify edition-gated EE seams stay completely inert on Essentials (CE)
    await startInvoiceAutopay(ceDb, tenant, invoice2.invoiceId);
    expect(await chargeInvoiceWithAutopayNow(tenant, invoice2.invoiceId)).toBe(false);
    expect(eePaymentSpies.startInvoiceAutopay).not.toHaveBeenCalled();
    expect(eePaymentSpies.chargeInvoiceNow).not.toHaveBeenCalled();
    expect(eePaymentSpies.hasEnabledProvider).not.toHaveBeenCalled();
  }, 180_000);
});
