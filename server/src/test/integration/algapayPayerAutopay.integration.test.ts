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
  userType: 'client' as 'internal' | 'client',
  contactId: null as string | null,
  hasMspPermission: true,
}));

const sharedSecrets = vi.hoisted(() => new Map<string, string>());

vi.mock('@alga-psa/core/secrets', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/core/secrets')>();
  return {
    ...actual,
    getSecretProviderInstance: vi.fn(async () => ({
      getAppSecret: vi.fn(async () => undefined),
      getTenantSecret: async (t: string, n: string) => sharedSecrets.get(`${t}/${n}`),
      setTenantSecret: async (t: string, n: string, v: string) => {
        sharedSecrets.set(`${t}/${n}`, v);
      },
      deleteTenantSecret: async (t: string, n: string) => {
        sharedSecrets.delete(`${t}/${n}`);
      },
    })),
  };
});

vi.mock('@alga-psa/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/auth')>();
  return {
    ...actual,
    withAuth: (action: (...args: any[]) => unknown) => (...args: any[]) =>
      action(
        {
          user_id: authContext.userId,
          user_type: authContext.userType,
          tenant: authContext.tenant,
          contact_id: authContext.contactId,
        },
        { tenant: authContext.tenant },
        ...args,
      ),
    withOptionalAuth: (action: (...args: any[]) => unknown) => (...args: any[]) =>
      action(
        {
          user_id: authContext.userId,
          user_type: authContext.userType,
          tenant: authContext.tenant,
          contact_id: authContext.contactId,
        },
        { tenant: authContext.tenant },
        ...args,
      ),
    getSession: vi.fn(async () => ({
      user: {
        user_id: authContext.userId,
        user_type: authContext.userType,
        tenant: authContext.tenant,
        contact_id: authContext.contactId,
      },
      tenant: authContext.tenant,
    })),
    hasPermission: vi.fn(async () => authContext.hasMspPermission),
    AuthenticationError: class AuthenticationError extends Error {},
  };
});

vi.mock('@alga-psa/auth/rbac', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/auth/rbac')>();
  return {
    ...actual,
    hasPermission: vi.fn(async () => authContext.hasMspPermission),
  };
});

vi.mock('../../lib/auth/rbac', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/auth/rbac')>();
  return {
    ...actual,
    hasPermission: vi.fn(async () => authContext.hasMspPermission),
  };
});

vi.mock('@alga-psa/billing/lib/authHelpers', () => ({
  getCurrentUserAsync: vi.fn(async () => ({
    user_id: authContext.userId,
    user_type: authContext.userType,
    tenant: authContext.tenant,
    contact_id: authContext.contactId,
  })),
}));

import {
  ALGAPAY_FEATURE_FLAG,
  AlgaPayConnectionService,
  AlgaPaySyncEngine,
  createAlgaPayExternalReferenceResolver,
  createAlgaPaySyncHandlerRegistry,
  createKnexAlgaPayConnectionStore,
  createKnexAlgaPaySyncStore,
  registerAlgaPayAuthorizationHandlers,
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
import { getOrCreateInvoicePaymentLink } from '@alga-psa/billing/actions/paymentActions';
import { finalizeInvoiceWithKnex } from '@alga-psa/billing/actions/invoiceModification';
import { applyCreditToInvoiceInternal } from '@alga-psa/billing/services/creditApplicationService';
import { reverseCreditApplicationsForInvoice } from '@alga-psa/billing/lib/creditReversal';
import { recordExternalPayment } from '@alga-psa/billing/services/accountingSync/recordExternalPayment';
import {
  approveClientPortalAlgaPayInvoiceAction,
  getClientPortalAlgaPayInvoiceContextsAction,
  getClientPortalAlgaPayOverviewAction,
  getClientPortalInvoicePaymentLink,
  revokeClientPortalAlgaPayConsentAction,
  startClientPortalAlgaPaySessionAction,
  updateClientPortalAlgaPayPolicyAction,
} from '@alga-psa/client-portal/actions';
import {
  getMspBillingProfileAlgaPaySettingsAction,
  revokeMspBillingProfileAlgaPayConsentAction,
  startMspBillingProfileAlgaPaySessionAction,
  updateMspBillingProfileAlgaPayPolicyAction,
} from '@alga-psa/clients/actions';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { describeWithDb } from '../../../test-utils/requireDb';
import { readAlgaPayPollHandle } from '../../../test-utils/algapay';
import { createClient, createTenant } from '../../../test-utils/testDataFactory';

/**
 * Migrated PostgreSQL + S1 AlgaPay sandbox simulator integration tests for Slice S13
 * (plan pl-9b55ce36, feature F009, test T006).
 *
 * Run: TEST_DB_PORT=5432 npx vitest run --root server src/test/integration/algapayPayerAutopay.integration.test.ts
 */

wireLocalTestDbEnv();
const describeDb = await describeWithDb();
const databaseName = `algapay_s13_t006_${randomUUID().replaceAll('-', '')}`;
let db: Knex;
let host: EmulatorHost;
let controlUrl: string;
let apiBaseUrl: string;

const CONFIG: AlgaPayServerConfig = {
  environment: 'sandbox',
  installationId: 's13-t006-essentials-appliance',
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

const secretStore: AlgaPaySecretStore = {
  get: async (t, n) => sharedSecrets.get(`${t}/${n}`),
  set: async (t, n, v) => void sharedSecrets.set(`${t}/${n}`, v),
  delete: async (t, n) => void sharedSecrets.delete(`${t}/${n}`),
};

describeDb(
  'AlgaPay Slice S13 / F009 (T006) — hosted payment, saved-method & profile-scoped autopay controls (migrated PostgreSQL + S1 simulator)',
  () => {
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
      const registry = registerAlgaPayAuthorizationHandlers(
        registerAlgaPayConfirmationHandlers(
          registerAlgaPayDelegationMutationHandlers(
            registerAlgaPayPublishHandlers(createAlgaPaySyncHandlerRegistry()),
          ),
        ),
      );
      return new AlgaPaySyncEngine({
        store: syncStore,
        secrets: secretStore,
        config: CONFIG,
      isCollectionEnabled: (tenantId) => featureFlags.isEnabled(ALGAPAY_FEATURE_FLAG, { tenantId }),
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
      const handle = await readAlgaPayPollHandle(secretStore, tenant, connId);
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

    async function seedPortalUserWithBillingRead(params: {
      tenant: string;
      clientId: string;
      permittedProfileIds?: string[];
    }): Promise<{ userId: string; contactId: string }> {
      const { tenant, clientId, permittedProfileIds } = params;
      const contactId = randomUUID();
      const userId = randomUUID();
      const roleId = randomUUID();
      const permId = randomUUID();

      await db('contacts').insert({
        tenant,
        contact_name_id: contactId,
        client_id: clientId,
        full_name: `Payer ${contactId.slice(0, 6)}`,
        email: `payer-${contactId.slice(0, 6)}@example.test`,
      });
      await db('users').insert({
        tenant,
        user_id: userId,
        username: `payer_${userId.slice(0, 8)}`,
        hashed_password: 'test-not-a-real-hash',
        email: `payer-${userId.slice(0, 6)}@example.test`,
        first_name: 'Portal',
        last_name: `User ${userId.slice(0, 6)}`,
        user_type: 'client',
        contact_id: contactId,
      });

      const existingPerm = await db('permissions')
        .where({ tenant, resource: 'billing', action: 'read' })
        .first('permission_id');
      const effectivePermId = existingPerm?.permission_id ?? permId;
      if (!existingPerm) {
        await db('permissions').insert({
          tenant,
          permission_id: effectivePermId,
          resource: 'billing',
          action: 'read',
          msp: false,
          client: true,
        });
      }
      await db('roles').insert({
        tenant,
        role_id: roleId,
        role_name: `Portal Billing Role ${roleId.slice(0, 6)}`,
        msp: false,
        client: true,
      });
      await db('role_permissions').insert({
        tenant,
        role_id: roleId,
        permission_id: effectivePermId,
      });
      await db('user_roles').insert({
        tenant,
        user_id: userId,
        role_id: roleId,
      });

      if (permittedProfileIds && permittedProfileIds.length > 0) {
        for (const bpId of permittedProfileIds) {
          await db('client_portal_user_billing_profiles').insert({
            tenant,
            user_id: userId,
            billing_profile_id: bpId,
          });
        }
      }

      return { userId, contactId };
    }

    async function seedAndFinalizeInvoice(params: {
      tenant: string;
      connectionId: string;
      clientId: string;
      billingProfileId: string | null;
      totalAmount: number;
      dueInDays?: number;
      currencyCode?: string;
      prepayment?: boolean;
      /** Run finalization's credit step, which records that credit is settled. */
      autoApply?: boolean;
    }): Promise<{
      invoiceId: string;
      delegationId: string;
      remoteRequestId: string;
      revision: number;
      hostedUrl: string;
    }> {
      const invoiceId = randomUUID();
      const dueInDays = params.dueInDays ?? 14;
      const now = host.clock.now();

      await db('invoices').insert({
        tenant: params.tenant,
        invoice_id: invoiceId,
        invoice_number: `INV-${invoiceId.slice(0, 8).toUpperCase()}`,
        invoice_date: now,
        due_date: new Date(now.getTime() + dueInDays * 24 * 60 * 60 * 1000),
        subtotal: params.totalAmount,
        tax: 0,
        total_amount: params.totalAmount,
        credit_applied: 0,
        status: 'draft',
        finalized_at: null,
        is_manual: false,
        is_prepayment: params.prepayment ?? false,
        invoice_type: 'standard',
        client_id: params.clientId,
        billing_profile_id: params.billingProfileId,
        currency_code: params.currencyCode ?? 'USD',
        tax_source: 'internal',
        algapay_preferences: JSON.stringify({ enabled: true } satisfies AlgapayPreferencesJson),
      });

      await db('invoice_charges').insert({
        tenant: params.tenant,
        invoice_id: invoiceId,
        description: 'Managed Services',
        quantity: 1,
        unit_price: params.totalAmount,
        total_price: params.totalAmount,
        net_amount: params.totalAmount,
        tax_rate: 0,
        is_manual: true,
      });

      await finalizeInvoiceWithKnex(invoiceId, db, params.tenant, null, {
        internalValidation: true,
        skipAutoApply: !params.autoApply,
      });

      const engine = makeEngine();
      await engine.dispatchOutbox(params.tenant, params.connectionId, { limit: 10 });
      await engine.pollEvents(params.tenant, params.connectionId);

      const delegation = await db('algapay_invoice_delegations')
        .where({ tenant: params.tenant, invoice_id: invoiceId })
        .first();
      expect(delegation).toBeTruthy();
      expect(delegation.remote_request_id).toBeTruthy();
      expect(delegation.hosted_url).toMatch(/^https:\/\/sandbox\.pay\.algapay\.com\/r\//);

      return {
        invoiceId,
        delegationId: delegation.delegation_id as string,
        remoteRequestId: delegation.remote_request_id as string,
        revision: Number(delegation.revision),
        hostedUrl: delegation.hosted_url as string,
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
        description: 'S13 test credit',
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
        seed: 1313,
      });
      const started = await host.start();
      controlUrl = `http://127.0.0.1:${started.controlPort}`;
      apiBaseUrl = `http://127.0.0.1:${started.ports.algapay}/v1`;

      // Run in Essentials (CE) mode to verify zero EE runtime dependencies.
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
        secrets: secretStore,
        config: CONFIG,
        clock: () => host.clock.now(),
        clientFactory: makeClientFactory(),
      });
    }, 180_000);

    beforeEach(async () => {
      host.clock.resetOffset();
      authContext.userType = 'client';
      authContext.hasMspPermission = true;
      featureFlags.clearCache();
      featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, true);
    });

    afterAll(async () => {
      featureFlags.clearCache();
      restoreEnv();
      await destroyTenantConnection().catch(() => undefined);
      if (host) await host.stop().catch(() => undefined);
      if (db) await db.destroy().catch(() => undefined);
    });

    it.each([
      { invoiceType: 'standard', prepayment: false },
      { invoiceType: 'prepayment', prepayment: true },
    ])('T006 — $invoiceType checkout, profile scope, cap approval, amendment and revocation', async ({ invoiceType, prepayment }) => {
      const tenantA = await createTenant(db, 's13-t006-tenant-a');
      const tenantB = await createTenant(db, 's13-t006-tenant-b');
      const { connectionId, remoteConnectionId } = await connectTenant(tenantA);
      const engine = makeEngine();

      const clientA = await createClient(db, tenantA, 'Acme Corp');
      const clientOther = await createClient(db, tenantA, 'Other Client');
      const profileA = randomUUID();
      const profileB = randomUUID();
      const profileOtherClient = randomUUID();

      await db('client_billing_profiles').insert([
        {
          tenant: tenantA,
          billing_profile_id: profileA,
          client_id: clientA,
          name: 'Profile A (North)',
          is_default: true,
          is_active: true,
        },
        {
          tenant: tenantA,
          billing_profile_id: profileB,
          client_id: clientA,
          name: 'Profile B (South)',
          is_default: false,
          is_active: true,
        },
        {
          tenant: tenantA,
          billing_profile_id: profileOtherClient,
          client_id: clientOther,
          name: 'Other Client Profile',
          is_default: true,
          is_active: true,
        },
      ]);

      // Portal user restricted ONLY to Profile A
      const portalUser = await seedPortalUserWithBillingRead({
        tenant: tenantA,
        clientId: clientA,
        permittedProfileIds: [profileA],
      });

      authContext.tenant = tenantA;
      authContext.userId = portalUser.userId;
      authContext.contactId = portalUser.contactId;
      authContext.userType = 'client';

      // 1. Flag-off check: every S13 action refuses when `alga-pay` is off
      featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
      const flagOffOverview = await getClientPortalAlgaPayOverviewAction();
      expect(flagOffOverview).toMatchObject({ actionError: expect.any(String) });
      const flagOffSession = await startClientPortalAlgaPaySessionAction({
        billingProfileId: profileA,
      });
      expect(flagOffSession).toMatchObject({ actionError: expect.any(String) });
      featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, true);

      // 2. Permitted overview only exposes Profile A (never Profile B)
      const initialOverview = await getClientPortalAlgaPayOverviewAction();
      expect('profiles' in initialOverview && initialOverview.available).toBe(true);
      if (!('profiles' in initialOverview)) throw new Error('expected overview');
      expect(initialOverview.profiles.map((p) => p.billingProfileId)).toEqual([profileA]);

      // 3. Enroll Profile A through hosted payer session -> complete on AlgaPay -> sync projection
      const session = await startClientPortalAlgaPaySessionAction({
        billingProfileId: profileA,
        purpose: 'autopay_authorization',
      });
      if (!('hostedUrl' in session)) throw new Error(`expected session, got ${JSON.stringify(session)}`);
      expect(session.hostedUrl).toMatch(/^https:\/\/sandbox\.pay\.algapay\.com\/p\//);

      const { authorization } = await control('algapay/actions/complete-payer-authorization', {
        connectionId: remoteConnectionId,
        sessionId: session.sessionId,
        method: 'ach_debit',
        maskedLabel: 'Checking ••••4821',
        maxAmount: 50_000,
        currency: 'USD',
      });

      await engine.pollEvents(tenantA, connectionId);

      // Configure schedule = finalization + 2 days notice, cap = $500.00 (50_000 minor units)
      const updatedPolicy = await updateClientPortalAlgaPayPolicyAction({
        billingProfileId: profileA,
        maxAmountMinor: 50_000,
        scheduleTiming: 'finalization',
        advanceNoticeDays: 2,
      });
      if (!('consentStatus' in updatedPolicy)) {
        throw new Error(`expected profile view, got ${JSON.stringify(updatedPolicy)}`);
      }
      expect(updatedPolicy.consentStatus).toBe('active');
      expect(updatedPolicy.maskedLabel).toBe('Checking ••••4821');
      expect(updatedPolicy.method).toBe('ach_debit');
      expect(updatedPolicy.maxAmountMinor).toBe(50_000);
      expect(updatedPolicy.scheduleTiming).toBe('finalization');
      expect(updatedPolicy.advanceNoticeDays).toBe(2);

      // Verify ZERO credential columns/values persisted in DB row
      const dbAuthzRow = await db('algapay_billing_profile_authorizations')
        .where({ tenant: tenantA, billing_profile_id: profileA })
        .first();
      expect(dbAuthzRow.consent_status).toBe('active');
      expect(dbAuthzRow.masked_label).toBe('Checking ••••4821');
      expect(dbAuthzRow.authorization_reference).toBe(authorization.authorization_reference);
      const columnNames = Object.keys(dbAuthzRow).join(',');
      expect(columnNames).not.toMatch(/card_number|pan|cvv|routing|account_number|token|secret/i);

      const profileSchedule = async () => {
        const overview = await getClientPortalAlgaPayOverviewAction();
        if (!('profiles' in overview)) throw new Error('expected payer profiles');
        return overview.profiles.find((profile) => profile.billingProfileId === profileA)?.nextAttemptAt;
      };
      expect(await profileSchedule()).toBeNull();
      const dueDatePolicy = {
        billingProfileId: profileA, maxAmountMinor: 50_000, scheduleTiming: 'due_date' as const,
        advanceNoticeDays: 2,
      };
      await updateClientPortalAlgaPayPolicyAction(dueDatePolicy);
      const scheduleInvoice = (dueInDays: number, billingProfileId: string | null) => seedAndFinalizeInvoice({
        tenant: tenantA, connectionId, clientId: clientA, billingProfileId,
        totalAmount: 15_000, dueInDays,
      });
      const firstScheduled = await scheduleInvoice(5, profileA);
      const nextScheduled = await scheduleInvoice(10, null);
      const firstDate = (await findRemoteRequest(firstScheduled.remoteRequestId))!.collection.scheduled_for;
      const nextDate = (await findRemoteRequest(nextScheduled.remoteRequestId))!.collection.scheduled_for;
      expect(firstDate).toBeTruthy();
      expect(nextDate).toBeTruthy();
      expect(firstDate).not.toEqual(nextDate);
      expect(await profileSchedule()).toEqual(firstDate);
      const reservationId = randomUUID();
      await db('algapay_attempt_reservations').insert({
        tenant: tenantA, reservation_id: reservationId, connection_id: connectionId,
        delegation_id: firstScheduled.delegationId, attempt_ref: 'att_profile_schedule_conflict',
        revision: firstScheduled.revision, amount_minor: 15_000, currency_code: 'USD', status: 'reserved',
        expires_at: new Date(host.clock.now().getTime() + 60_000),
      });
      expect(await profileSchedule()).toEqual(nextDate);
      await db('algapay_attempt_reservations').where({ tenant: tenantA, reservation_id: reservationId })
        .update({ status: 'released' });
      expect(await profileSchedule()).toEqual(firstDate);
      for (const [invoiceId, expected] of [
        [firstScheduled.invoiceId, nextDate],
        [nextScheduled.invoiceId, null],
      ] as const) {
        expect(await recordExternalPayment(db, tenantA, {
          invoiceId, amount: 15_000, provider: 'check',
        })).toMatchObject({ success: true });
        expect(await profileSchedule()).toEqual(expected);
      }
      await engine.dispatchOutbox(tenantA, connectionId, { limit: 10 });
      await updateClientPortalAlgaPayPolicyAction({ ...dueDatePolicy, scheduleTiming: 'finalization' });

      // 4. Unauthorized Profile B & cross-client / cross-tenant denials across ALL actions + hosted pay links
      const denyStartB = await startClientPortalAlgaPaySessionAction({ billingProfileId: profileB });
      expect(denyStartB).toMatchObject({ permissionError: expect.any(String) });

      const denyPolicyB = await updateClientPortalAlgaPayPolicyAction({
        billingProfileId: profileB,
        maxAmountMinor: 10_000,
        scheduleTiming: 'due_date',
        advanceNoticeDays: 3,
      });
      expect(denyPolicyB).toMatchObject({ permissionError: expect.any(String) });

      const denyRevokeB = await revokeClientPortalAlgaPayConsentAction({
        billingProfileId: profileB,
      });
      expect(denyRevokeB).toMatchObject({ permissionError: expect.any(String) });

      // Publish an invoice on Profile B and verify Profile-A-only portal user is denied hosted pay link & approval
      const invProfileB = await seedAndFinalizeInvoice({
        tenant: tenantA,
        connectionId,
        clientId: clientA,
        billingProfileId: profileB,
        totalAmount: 20_000,
      });
      const payLinkB = await getClientPortalInvoicePaymentLink(invProfileB.invoiceId);
      expect(payLinkB).toMatchObject({ success: false, error: { code: 'access_denied' } });
      expect(await getOrCreateInvoicePaymentLink(invProfileB.invoiceId)).toBeNull();
      const approveB = await approveClientPortalAlgaPayInvoiceAction({
        invoiceId: invProfileB.invoiceId,
        expectedAmountMinor: 20_000,
        expectedRevision: invProfileB.revision,
        expectedCurrencyCode: 'USD',
      });
      expect(approveB).toMatchObject({ actionError: expect.any(String) });

      // Cross-tenant MSP read denial (tenantB cannot read tenantA's profile)
      authContext.tenant = tenantB;
      authContext.userType = 'internal';
      const crossTenantRead = await getMspBillingProfileAlgaPaySettingsAction({
        clientId: clientA,
        billingProfileId: profileA,
      });
      expect(crossTenantRead).toMatchObject({ actionError: expect.any(String) });

      // Restore portal user on tenantA
      authContext.tenant = tenantA;
      authContext.userId = portalUser.userId;
      authContext.contactId = portalUser.contactId;
      authContext.userType = 'client';

      // 5. Finalize an ABOVE-CAP invoice ($750.00 > $500.00 cap) on Profile A
      const invAboveCap = await seedAndFinalizeInvoice({
        tenant: tenantA,
        connectionId,
        clientId: clientA,
        billingProfileId: profileA,
        totalAmount: 75_000,
        dueInDays: 14,
        prepayment,
      });
      expect(await db('invoices').where({ tenant: tenantA, invoice_id: invAboveCap.invoiceId }).first())
        .toMatchObject({ invoice_type: invoiceType });

      // Remote payment request was published in automatic mode with Profile A's authorization_reference
      const remoteReq = await findRemoteRequest(invAboveCap.remoteRequestId);
      expect(remoteReq?.collection.mode).toBe('automatic');
      expect(remoteReq?.authorization_reference).toBe(authorization.authorization_reference);
      expect(remoteReq?.collection.scheduled_for).toBeTruthy();

      // Permitted portal user CAN retrieve hosted pay link for Profile A's invoice
      const payLinkA = await getClientPortalInvoicePaymentLink(invAboveCap.invoiceId);
      expect(payLinkA).toEqual({
        success: true,
        data: { paymentUrl: invAboveCap.hostedUrl },
      });

      // Portal invoice context shows exceedsCap = true, capApproved = false
      const contextsBefore = await getClientPortalAlgaPayInvoiceContextsAction({
        invoiceIds: [invAboveCap.invoiceId, invProfileB.invoiceId],
      });
      if ('actionError' in contextsBefore || 'permissionError' in contextsBefore) {
        throw new Error('expected invoice contexts');
      }
      expect(contextsBefore[invProfileB.invoiceId]).toBeUndefined();
      expect(contextsBefore[invAboveCap.invoiceId]?.autopay).toMatchObject({
        active: true,
        maskedLabel: 'Checking ••••4821',
        exceedsCap: true,
        maxAmountMinor: 50_000,
        capApproved: false,
      });

      const delegationRow = () => db('algapay_invoice_delegations')
        .where({ tenant: tenantA, delegation_id: invAboveCap.delegationId });
      const current = await delegationRow().first();
      for (const invalid of [
        { effective_amount_minor: null },
        { effective_amount_minor: 74_999 },
        { state: 'withdrawn' },
        { coordination_state: { pending_action: 'amend_pending' } },
      ]) {
        await delegationRow().update(invalid);
        const context = await getClientPortalAlgaPayInvoiceContextsAction({ invoiceIds: [invAboveCap.invoiceId] });
        expect(context).toMatchObject({
          [invAboveCap.invoiceId]: { hostedUrlReady: false, hostedUrlPending: false, autopay: null },
        });
        await delegationRow().update({
          effective_amount_minor: current.effective_amount_minor,
          state: current.state,
          coordination_state: current.coordination_state,
        });
      }
      for (const status of ['reserved', 'confirmed']) {
        const reservationId = randomUUID();
        await db('algapay_attempt_reservations').insert({
          tenant: tenantA, reservation_id: reservationId, connection_id: connectionId,
          delegation_id: invAboveCap.delegationId, attempt_ref: `att_s12_${status}`,
          revision: current.revision, amount_minor: 75_000, currency_code: 'USD', status,
          expires_at: new Date(host.clock.now().getTime() + 60_000),
        });
        const context = await getClientPortalAlgaPayInvoiceContextsAction({ invoiceIds: [invAboveCap.invoiceId] });
        expect(context).toMatchObject({
          [invAboveCap.invoiceId]: { hostedUrlReady: false, hostedUrlPending: false, autopay: null },
        });
        await db('algapay_attempt_reservations').where({ tenant: tenantA, reservation_id: reservationId })
          .update({ status: 'released' });
      }
      const restoredContext = await getClientPortalAlgaPayInvoiceContextsAction({ invoiceIds: [invAboveCap.invoiceId] });
      expect(restoredContext).toMatchObject({
        [invAboveCap.invoiceId]: { hostedUrlReady: true, balanceDueMinor: 75_000 },
      });

      // 5a. Premature confirmation BEFORE advanceNoticeDays (2 days) -> deferred (`schedule_not_due`)
      const { attempt: earlyAtt } = await control('algapay/actions/request-confirmation', {
        connectionId: remoteConnectionId,
        requestId: invAboveCap.remoteRequestId,
      });
      await engine.pollEvents(tenantA, connectionId);
      await engine.dispatchOutbox(tenantA, connectionId, { limit: 10 });
      expect(
        await db('algapay_attempt_reservations').where({ tenant: tenantA, attempt_ref: earlyAtt.attempt_id }),
      ).toHaveLength(0);
      expect(await findRemotePaymentsForRequest(invAboveCap.remoteRequestId)).toHaveLength(0);

      // Advance clock past 2-day advance notice (refresh OAuth credentials + renew authority since 2d > 24h)
      host.clock.advance?.(3 * 24 * 60 * 60 * 1000);
      await connService.refreshState(tenantA, connectionId);
      const freshAuthority = new Date(host.clock.now().getTime() + 24 * 60 * 60 * 1000);
      // Renew remote payment request authority via simulator client
      const credsJson = await secretStore.get(tenantA, `algapay_credentials_${connectionId}`);
      const creds = JSON.parse(credsJson!);
      const rawClient = makeClientFactory()(creds.access_token, { writerGeneration: 1 });
      const renewedReq = await rawClient.renewPaymentRequest(
        invAboveCap.remoteRequestId,
        { authority_until: freshAuthority.toISOString(), reason: 'Refresh authority after notice window' },
        { ifMatch: invAboveCap.revision, idempotencyKey: 's13-renew-1' },
      );
      await db('algapay_invoice_delegations')
        .where({ tenant: tenantA, delegation_id: invAboveCap.delegationId })
        .update({
          authority_expires_at: freshAuthority,
          revision: renewedReq.revision,
        });
      await engine.pollEvents(tenantA, connectionId);
      const revBeforeAmend = renewedReq.revision;

      // 5b. Schedule reached, STILL above cap without approval -> deferred (`approval_cap_exceeded`)
      const { attempt: capBlockedAtt } = await control('algapay/actions/request-confirmation', {
        connectionId: remoteConnectionId,
        requestId: invAboveCap.remoteRequestId,
      });
      await engine.pollEvents(tenantA, connectionId);
      await engine.dispatchOutbox(tenantA, connectionId, { limit: 10 });
      expect(
        await db('algapay_attempt_reservations').where({
          tenant: tenantA,
          attempt_ref: capBlockedAtt.attempt_id,
        }),
      ).toHaveLength(0);
      expect(await findRemotePaymentsForRequest(invAboveCap.remoteRequestId)).toHaveLength(0);

      // 5c. Payer approves exact revision/amount -> approval recorded
      const approved = await approveClientPortalAlgaPayInvoiceAction({
        invoiceId: invAboveCap.invoiceId,
        expectedAmountMinor: 75_000,
        expectedRevision: revBeforeAmend,
        expectedCurrencyCode: 'USD',
      });
      if (!('approvalId' in approved)) {
        throw new Error(`expected approval, got ${JSON.stringify(approved)}`);
      }
      expect(approved.approvedRevision).toBe(revBeforeAmend);
      expect(approved.approvedAmountMinor).toBe(75_000);

      // 5d. Amend invoice via partial credit ($100 -> $650 remaining, still > $500 cap) ->
      //     INVALIDATES prior approval on revBeforeAmend!
      await seedClientCredit(tenantA, clientA, 10_000);
      await applyCreditToInvoiceInternal(
        tenantA,
        { user_id: authContext.userId } as any,
        clientA,
        invAboveCap.invoiceId,
        10_000,
        { automatic: true },
      );
      await engine.dispatchOutbox(tenantA, connectionId, { limit: 10 });
      await engine.pollEvents(tenantA, connectionId);

      const approvalAfterAmend = await db('algapay_invoice_cap_approvals')
        .where({ tenant: tenantA, approval_id: approved.approvalId })
        .first();
      expect(approvalAfterAmend.status).toBe('invalidated');

      // Confirmation on amended revision MUST defer again until payer re-approves amended revision
      const { attempt: postAmendAtt } = await control('algapay/actions/request-confirmation', {
        connectionId: remoteConnectionId,
        requestId: invAboveCap.remoteRequestId,
      });
      await engine.pollEvents(tenantA, connectionId);
      await engine.dispatchOutbox(tenantA, connectionId, { limit: 10 });
      expect(
        await db('algapay_attempt_reservations').where({
          tenant: tenantA,
          attempt_ref: postAmendAtt.attempt_id,
        }),
      ).toHaveLength(0);
      expect(await findRemotePaymentsForRequest(invAboveCap.remoteRequestId)).toHaveLength(0);

      const stale = await approveClientPortalAlgaPayInvoiceAction({
        invoiceId: invAboveCap.invoiceId,
        expectedAmountMinor: 75_000,
        expectedRevision: revBeforeAmend,
        expectedCurrencyCode: 'USD',
      });
      expect(stale).toMatchObject({ actionError: expect.stringMatching(/Refresh the invoice/) });
      expect(await db('algapay_invoice_cap_approvals').where({
        tenant: tenantA, delegation_id: invAboveCap.delegationId, status: 'active',
      })).toHaveLength(0);

      // Re-approve amended revision ($650) -> confirmation NOW approves!
      const reapproved = await approveClientPortalAlgaPayInvoiceAction({
        invoiceId: invAboveCap.invoiceId,
        expectedAmountMinor: 65_000,
        expectedRevision: revBeforeAmend + 1,
        expectedCurrencyCode: 'USD',
      });
      if (!('approvalId' in reapproved)) throw new Error('expected re-approval');
      expect(reapproved.approvedRevision).toBe(revBeforeAmend + 1);
      expect(reapproved.approvedAmountMinor).toBe(65_000);

      expect(await getClientPortalAlgaPayInvoiceContextsAction({ invoiceIds: [invAboveCap.invoiceId] }))
        .toMatchObject({
          [invAboveCap.invoiceId]: { canPay: true, balanceDueMinor: 65_000, autopay: { capApproved: true } },
        });
      if (!prepayment) {
        await db.transaction(async (trx) => {
          await trx('invoices').where({ tenant: tenantA, invoice_id: invAboveCap.invoiceId }).forUpdate().first();
          const reversal = await reverseCreditApplicationsForInvoice(
            trx, tenantA, invAboveCap.invoiceId, authContext.userId, 's12_credit_unapplied', true,
          );
          expect(reversal.totalRestored).toBe(10_000);
        });
        await engine.dispatchOutbox(tenantA, connectionId, { limit: 10 });
        await engine.pollEvents(tenantA, connectionId);
        const staleAfterReversal = await approveClientPortalAlgaPayInvoiceAction({
          invoiceId: invAboveCap.invoiceId,
          expectedAmountMinor: 65_000,
          expectedRevision: revBeforeAmend + 1,
          expectedCurrencyCode: 'USD',
        });
        expect(staleAfterReversal).toMatchObject({ actionError: expect.stringMatching(/Refresh the invoice/) });
        expect(await db('algapay_invoice_cap_approvals').where({
          tenant: tenantA, delegation_id: invAboveCap.delegationId, status: 'active',
        })).toHaveLength(0);
        const refreshedRequest = await findRemoteRequest(invAboveCap.remoteRequestId);
        expect(refreshedRequest?.amount_remaining).toBe(75_000);
        const refreshedApproval = await approveClientPortalAlgaPayInvoiceAction({
          invoiceId: invAboveCap.invoiceId,
          expectedAmountMinor: 75_000,
          expectedRevision: refreshedRequest!.revision,
          expectedCurrencyCode: 'USD',
        });
        expect(refreshedApproval).toMatchObject({ approvedAmountMinor: 75_000 });
      }

      const { attempt: approvedAtt } = await control('algapay/actions/request-confirmation', {
        connectionId: remoteConnectionId,
        requestId: invAboveCap.remoteRequestId,
      });
      await engine.pollEvents(tenantA, connectionId);
      await engine.dispatchOutbox(tenantA, connectionId, { limit: 10 });
      expect(await findRemotePaymentsForRequest(invAboveCap.remoteRequestId)).toHaveLength(1);
      const reservation = await db('algapay_attempt_reservations')
        .where({ tenant: tenantA, attempt_ref: approvedAtt.attempt_id }).first();
      expect(reservation?.status).toBe('confirmed');
      expect(Number(reservation?.amount_minor)).toBe(prepayment ? 65_000 : 75_000);

      const reservationContext = await getClientPortalAlgaPayInvoiceContextsAction({
        invoiceIds: [invAboveCap.invoiceId],
      });
      expect(reservationContext).toMatchObject({
        [invAboveCap.invoiceId]: { hostedUrlReady: false, hostedUrlPending: false, autopay: null },
      });

      // 6. Revoke consent & replay confirmation on a new invoice -> ZERO new debits and ZERO reservations
      const invBeforeRevoke = await seedAndFinalizeInvoice({
        tenant: tenantA,
        connectionId,
        clientId: clientA,
        billingProfileId: profileA,
        totalAmount: 15_000,
        dueInDays: 1,
      });

      featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
      try {
        expect(await getClientPortalAlgaPayInvoiceContextsAction({ invoiceIds: [invBeforeRevoke.invoiceId] }))
          .toHaveProperty('actionError');
        const { attempt: flagOffAttempt } = await control('algapay/actions/request-confirmation', {
          connectionId: remoteConnectionId, requestId: invBeforeRevoke.remoteRequestId,
        });
        await engine.pollEvents(tenantA, connectionId);
        await engine.dispatchOutbox(tenantA, connectionId, { limit: 10 });
        expect(await db('algapay_attempt_reservations').where({
          tenant: tenantA, attempt_ref: flagOffAttempt.attempt_id,
        })).toHaveLength(0);
        expect(await findRemotePaymentsForRequest(invBeforeRevoke.remoteRequestId)).toHaveLength(0);
      } finally {
        featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, true);
      }

      const revokedView = await revokeClientPortalAlgaPayConsentAction({
        billingProfileId: profileA,
        reason: 'Switching payment arrangement',
      });
      if (!('consentStatus' in revokedView)) throw new Error('expected revoked view');
      expect(revokedView.consentStatus).toBe('revoked');
      expect(revokedView.nextAttemptAt).toBeNull();

      // Dispatch outbound authorization.revoke command to AlgaPay simulator
      await engine.dispatchOutbox(tenantA, connectionId, { limit: 10 });
      await engine.pollEvents(tenantA, connectionId);

      // Fresh confirmation request AFTER revocation -> deferred with zero reservations & zero payments
      const { attempt: afterRevokeAtt } = await control('algapay/actions/request-confirmation', {
        connectionId: remoteConnectionId,
        requestId: invBeforeRevoke.remoteRequestId,
      });
      await engine.pollEvents(tenantA, connectionId);
      await engine.dispatchOutbox(tenantA, connectionId, { limit: 10 });
      expect(
        await db('algapay_attempt_reservations').where({
          tenant: tenantA,
          attempt_ref: afterRevokeAtt.attempt_id,
        }),
      ).toHaveLength(0);
      expect(await findRemotePaymentsForRequest(invBeforeRevoke.remoteRequestId)).toHaveLength(0);

      // Replay confirmation request AFTER revocation -> STILL zero reservations & zero payments
      const { attempt: replayedRevokeAtt } = await control('algapay/actions/request-confirmation', {
        connectionId: remoteConnectionId,
        requestId: invBeforeRevoke.remoteRequestId,
      });
      await engine.pollEvents(tenantA, connectionId);
      await engine.dispatchOutbox(tenantA, connectionId, { limit: 10 });
      expect(
        await db('algapay_attempt_reservations').where({
          tenant: tenantA,
          attempt_ref: replayedRevokeAtt.attempt_id,
        }),
      ).toHaveLength(0);
      expect(await findRemotePaymentsForRequest(invBeforeRevoke.remoteRequestId)).toHaveLength(0);
    }, 120_000);

    it('F012 — exclusive ownership: zero direct Stripe scheduler overlap and existing direct mandates stay pinned to direct', async () => {
      const tenant = await createTenant(db, 's13-f012-exclusive');
      const { connectionId, remoteConnectionId } = await connectTenant(tenant);
      const engine = makeEngine();

      const clientId = await createClient(db, tenant, 'Hybrid Client');
      const profileAlgaPay = randomUUID();
      const profileDirect = randomUUID();
      await db('client_billing_profiles').insert([
        {
          tenant,
          billing_profile_id: profileAlgaPay,
          client_id: clientId,
          name: 'AlgaPay Profile',
          is_default: true,
          is_active: true,
        },
        {
          tenant,
          billing_profile_id: profileDirect,
          client_id: clientId,
          name: 'Direct Mandate Profile',
          is_default: false,
          is_active: true,
        },
      ]);

      // Simulate EE `billing_profile_autopay` table for direct-mandate exclusivity check
      const hadTable = await db.schema.hasTable('billing_profile_autopay');
      if (!hadTable) {
        await db.schema.createTable('billing_profile_autopay', (t) => {
          t.uuid('tenant').notNullable();
          t.uuid('billing_profile_id').notNullable();
          t.boolean('is_enabled').notNullable().defaultTo(true);
          t.uuid('payment_method_id');
          t.timestamp('authorized_at', { useTz: true });
        });
      }

      try {
        await db('billing_profile_autopay').insert({
          tenant,
          billing_profile_id: profileDirect,
          is_enabled: true,
        });

        // MSP user context
        authContext.tenant = tenant;
        authContext.userType = 'internal';
        authContext.userId = randomUUID();
        authContext.hasMspPermission = true;

        // 1. MSP view reports `hasDirectMandate: true` on Direct profile and refuses AlgaPay session start
        const directOverview = await getMspBillingProfileAlgaPaySettingsAction({
          clientId,
          billingProfileId: profileDirect,
        });
        if (!('hasDirectMandate' in directOverview)) throw new Error('expected MSP overview');
        expect(directOverview.hasDirectMandate).toBe(true);
        expect(directOverview.canManage).toBe(false);

        const directStartRefused = await startMspBillingProfileAlgaPaySessionAction({
          clientId,
          billingProfileId: profileDirect,
        });
        expect(directStartRefused).toMatchObject({ actionError: expect.any(String) });

        // 2. MSP enrolls AlgaPay on `profileAlgaPay` and sets `due_date` schedule
        const mspSession = await startMspBillingProfileAlgaPaySessionAction({
          clientId,
          billingProfileId: profileAlgaPay,
          purpose: 'autopay_authorization',
        });
        if (!('sessionId' in mspSession)) throw new Error('expected MSP session');
        await control('algapay/actions/complete-payer-authorization', {
          connectionId: remoteConnectionId,
          sessionId: mspSession.sessionId,
          method: 'card',
          maskedLabel: 'Visa ••••4242',
          maxAmount: 100_000,
          currency: 'USD',
        });
        await engine.pollEvents(tenant, connectionId);

        const policyUpdated = await updateMspBillingProfileAlgaPayPolicyAction({
          clientId,
          billingProfileId: profileAlgaPay,
          maxAmountMinor: 100_000,
          scheduleTiming: 'due_date',
          advanceNoticeDays: 3,
        });
        if (!('consentStatus' in policyUpdated)) throw new Error('expected MSP updated policy');
        expect(policyUpdated.consentStatus).toBe('active');
        expect(policyUpdated.maskedLabel).toBe('Visa ••••4242');

        // 3. Finalized invoice on AlgaPay profile resolves owner === 'algapay' -> direct scheduler NEVER runs
        const invAlgaPay = await seedAndFinalizeInvoice({
          tenant,
          connectionId,
          clientId,
          billingProfileId: profileAlgaPay,
          totalAmount: 30_000,
          dueInDays: 10,
          autoApply: true,
        });
        const ownerAlgaPay = await resolveInvoiceCollectionOwner({
          tenantId: tenant,
          invoiceId: invAlgaPay.invoiceId,
          purpose: 'autopay',
          knex: db,
        });
        expect(ownerAlgaPay).toEqual({ owner: 'algapay', reason: 'delegated', initialCreditResolved: true });
        expect(ownerPermitsDirectAutopay(ownerAlgaPay)).toBe(false);

        // 4. MSP revoke stops future attempts cleanly
        const revoked = await revokeMspBillingProfileAlgaPayConsentAction({
          clientId,
          billingProfileId: profileAlgaPay,
          reason: 'MSP admin revoked on client request',
        });
        if (!('consentStatus' in revoked)) throw new Error('expected revoked view');
        expect(revoked.consentStatus).toBe('revoked');

        // 5. Direct-mandate profile invoice stays pinned to direct (never delegated to AlgaPay)
        const directInvoiceId = randomUUID();
        await db('invoices').insert({
          tenant,
          invoice_id: directInvoiceId,
          invoice_number: `INV-DIR-${directInvoiceId.slice(0, 6)}`,
          invoice_date: host.clock.now(),
          due_date: new Date(host.clock.now().getTime() + 10 * 24 * 60 * 60 * 1000),
          subtotal: 20_000,
          tax: 0,
          total_amount: 20_000,
          credit_applied: 0,
          status: 'draft',
          finalized_at: null,
          is_manual: false,
          is_prepayment: false,
          invoice_type: 'standard',
          client_id: clientId,
          billing_profile_id: profileDirect,
          currency_code: 'USD',
          tax_source: 'internal',
          algapay_preferences: JSON.stringify({ enabled: true } satisfies AlgapayPreferencesJson),
        });
        await db('invoice_charges').insert({
          tenant,
          invoice_id: directInvoiceId,
          description: 'Legacy Direct Service',
          quantity: 1,
          unit_price: 20_000,
          total_price: 20_000,
          net_amount: 20_000,
          tax_rate: 0,
          is_manual: true,
        });
        await finalizeInvoiceWithKnex(directInvoiceId, db, tenant, null, {
          internalValidation: true,
        });
        expect(
          await db('algapay_invoice_delegations').where({ tenant, invoice_id: directInvoiceId }),
        ).toHaveLength(0);
      } finally {
        if (!hadTable) {
          await db.schema.dropTableIfExists('billing_profile_autopay');
        }
      }
    }, 120_000);
  },
);
