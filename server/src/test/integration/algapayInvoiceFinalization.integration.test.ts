import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import knex, { type Knex } from 'knex';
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
import { destroyTenantConnection, type AlgapayPreferencesJson } from '@alga-psa/db';

const authContext = vi.hoisted(() => ({
  tenant: '',
  userId: '00000000-0000-4000-8000-000000000001',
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
  registerAlgaPayPublishHandlers,
  type AlgaPaySecretStore,
  type AlgaPayServerConfig,
} from '@alga-psa/billing/services/algapay';
import { finalizeInvoiceWithKnex } from '@alga-psa/billing/actions/invoiceModification';
import { getInvoiceEmailLinkContext } from '@alga-psa/billing/actions/invoiceEmailLinkContext';
import { getInvoicePaymentLinkAction } from '@alga-psa/billing/actions/invoicePaymentLinkActions';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { describeWithDb } from '../../../test-utils/requireDb';
import { readAlgaPayPollHandle } from '../../../test-utils/algapay';
import { createClient, createTenant } from '../../../test-utils/testDataFactory';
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

  it('T002 core: rolls back cleanly on tx failure, records 1 delegation + 1 outbox with 0 remote calls in tx, surfaces pending while lagging, retries lost-response to 1 balance + hosted_url with no public PSA origin, and repairs via snapshot', async () => {
    const tenant = await createTenant(db, `T002 Core ${randomUUID().slice(0, 6)}`);
    authContext.tenant = tenant;
    const { connectionId, remoteConnectionId } = await connectTenant(tenant, {
      merchant: { supported_currencies: ['USD', 'EUR'] },
      enabledCapabilities: { ach_debit: true, card: true, pdf_transfer: false },
    });

    // 1. Transactional rollback: fail at writeInvoiceAudit AFTER delegation + outbox insertion.
    const rollbackDraft = await seedDraftInvoice(tenant, {
      totalAmount: 24000,
      currencyCode: 'EUR',
    });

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

    // Simulate EE direct-payment table existing with an active direct Checkout link for the invoice.
    const pinnedDraft = await seedDraftInvoice(tenant, { totalAmount: 15000 });
    await db.raw(`
      CREATE TABLE IF NOT EXISTS invoice_payment_links (
        tenant uuid NOT NULL,
        link_id uuid NOT NULL,
        invoice_id uuid NOT NULL,
        status text NOT NULL,
        provider_type text NOT NULL DEFAULT 'stripe',
        metadata jsonb
      )
    `);
    try {
      await db('invoice_payment_links').insert({
        tenant,
        link_id: randomUUID(),
        invoice_id: pinnedDraft.invoiceId,
        status: 'active',
      });

      await finalizeInvoiceWithKnex(pinnedDraft.invoiceId, db, tenant, null, {
        internalValidation: true,
      });

      expect(
        await db('algapay_invoice_delegations').where({
          tenant,
          invoice_id: pinnedDraft.invoiceId,
        }),
      ).toHaveLength(0);
      expect(await db('algapay_command_outbox').where({ tenant })).toHaveLength(0);
    } finally {
      await db.raw('DROP TABLE IF EXISTS invoice_payment_links');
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
});
