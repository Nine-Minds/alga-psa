/**
 * The hourly auto-pay reconcile on distributed tables.
 *
 * `payment_provider_configs` is local while the invoice and auto-pay tables are
 * distributed, so queries that plain PostgreSQL accepts are refused by Citus.
 * Runs the real activity, AutopayService and collection-owner resolver; only
 * Stripe, the Temporal client, email and event publishing are doubles.
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { Knex } from 'knex';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDbConnection } from '../../../../../server/test-utils/dbConfig';

const mocks = vi.hoisted(() => ({
  db: null as unknown,
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  publish: vi.fn(),
  sendEmail: vi.fn(),
  temporal: {
    workflow: {
      start: vi.fn(),
      getHandle: vi.fn(() => ({
        describe: async (): Promise<{ status: { name: string } }> => {
          throw Object.assign(new Error('not found'), { name: 'WorkflowNotFoundError' });
        },
      })),
    },
  },
  provider: {
    providerType: 'stripe',
    capabilities: () => ({ supportedCurrencies: ['USD', 'EUR'] }),
    hasUsableBankMandate: vi.fn(async () => true),
    savedPaymentMethodStanding: vi.fn(async () => 'attached'),
    chargeSavedPaymentMethod: vi.fn(),
    retrieveAttemptPaymentIntent: vi.fn(),
    retrieveAchAttemptPaymentIntent: vi.fn(),
    getAutopayIntent: vi.fn(),
    getAutopayCharge: vi.fn(),
    getPaymentLinkStatus: vi.fn(async () => null),
    expirePaymentLink: vi.fn(),
  },
}));
vi.mock('@alga-psa/db', async (importOriginal: () => Promise<typeof import('@alga-psa/db')>) => ({
  ...await importOriginal(),
  getConnection: async () => mocks.db,
}));
vi.mock('@alga-psa/core/logger', () => ({ default: mocks.logger }));
vi.mock('@ee/lib/payments/StripePaymentProvider', () => ({ createStripePaymentProvider: () => mocks.provider }));
vi.mock('@ee/lib/payments/stripeWebhookEvents', () => ({ reconcileStripeWebhookEvents: async () => true }));
vi.mock('@ee/lib/temporal/invoiceAutopay', () => ({
  signalInvoiceAutopay: vi.fn(), signalProfileAutopayChanged: vi.fn(), startInvoiceAutopay: vi.fn(),
}));
vi.mock('@ee/lib/temporal/client', () => ({ getTemporalClient: async () => mocks.temporal }));
vi.mock('@alga-psa/email', () => ({ getSystemEmailService: async () => ({ sendEmail: mocks.sendEmail }) }));
vi.mock('@alga-psa/tenancy/lib/tenantPortalUrl', async (importOriginal: () => Promise<typeof import('@alga-psa/tenancy/lib/tenantPortalUrl')>) => ({
  ...await importOriginal(),
  getTenantPortalBaseUrl: async () => 'https://billing.example.test',
}));
vi.mock('@alga-psa/event-bus/publishers', async (importOriginal: () => Promise<typeof import('@alga-psa/event-bus/publishers')>) => ({
  ...await importOriginal(),
  publishWorkflowEvent: mocks.publish,
}));

import { AutopayService } from '@ee/lib/payments/AutopayService';
import { listAutopayReconcileWork, startInvoiceAutopayWorkflow } from '../../activities/autopay-activities';

const DISTRIBUTED = ['billing_profile_autopay', 'client_billing_profiles', 'invoice_autopay_attempts', 'invoices', 'tenants'];
const DAY = 24 * 60 * 60 * 1000;
const daysAgo = (days: number) => new Date(Date.now() - days * DAY);
let db: Knex;

async function seedTenant(options: { autopayEnabled?: boolean; providerEnabled?: boolean } = {}) {
  const tenant = randomUUID();
  await db('tenants').insert({ tenant, client_name: 'Reconcile test', email: `${tenant}@example.test` });
  await db('payment_provider_configs').insert({ tenant, provider_type: 'stripe', is_enabled: options.providerEnabled ?? true,
    settings: { autopayEnabled: options.autopayEnabled ?? true } });
  return tenant;
}

/** A client with a default billing profile, a bank method and, unless told otherwise, an enabled mandate. */
async function seedClient(tenant: string, options: {
  mandate?: { is_enabled?: boolean; authorized_at?: unknown } | null; profileActive?: boolean;
} = {}) {
  const clientId = randomUUID();
  const profileId = randomUUID();
  const methodId = randomUUID();
  await db('clients').insert({ tenant, client_id: clientId, client_name: `Client ${clientId}`, default_currency_code: 'USD',
    billing_email: 'billing@example.test' });
  await db('client_billing_profiles').insert({ tenant, client_id: clientId, billing_profile_id: profileId, name: 'Default',
    is_default: true, is_active: options.profileActive ?? true });
  await db('client_payment_customers').insert({ tenant, client_id: clientId, billing_profile_id: profileId,
    provider_type: 'stripe', external_customer_id: `cus_${profileId}` });
  await db('payment_methods').insert({ tenant, client_id: clientId, billing_profile_id: profileId, payment_method_id: methodId,
    type: 'bank_account', last4: '1234', provider_type: 'stripe', external_customer_id: `cus_${profileId}`,
    external_payment_method_id: `pm_${methodId}`, bank_name: 'Bank fixture', bank_account_type: 'checking',
    bank_verification_status: 'verified', stripe_setup_intent_id: 'seti_bank', stripe_mandate_id: 'mandate_bank',
    mandate_acceptance_type: 'online', mandate_accepted_at: new Date(), status: 'active' });
  if (options.mandate !== null) {
    await db('billing_profile_autopay').insert({ tenant, client_id: clientId, billing_profile_id: profileId,
      payment_method_id: methodId, is_enabled: true, authorized_at: daysAgo(60), authorization_source: 'msp', ...options.mandate });
  }
  return { tenant, clientId, profileId, methodId };
}

async function seedInvoice(client: { tenant: string; clientId: string; profileId: string }, values: Record<string, unknown> = {}) {
  const invoiceId = randomUUID();
  await db('invoices').insert({ tenant: client.tenant, client_id: client.clientId, billing_profile_id: client.profileId,
    invoice_id: invoiceId, invoice_number: `INV-${invoiceId.slice(0, 13)}`, invoice_date: new Date(), due_date: new Date(),
    finalized_at: daysAgo(1), status: 'sent', total_amount: 10000, credit_applied: 0, currency_code: 'USD', ...values });
  return invoiceId;
}

async function seedAttempt(client: Awaited<ReturnType<typeof seedClient>>, invoiceId: string, values: Record<string, unknown>) {
  const attemptId = randomUUID();
  await db('invoice_autopay_attempts').insert({ tenant: client.tenant, attempt_id: attemptId, invoice_id: invoiceId,
    billing_profile_id: client.profileId, payment_method_id: client.methodId, attempt_number: 1, scheduled_for: new Date(),
    amount: 10000, currency: 'USD', provider_type: 'stripe', idempotency_key: attemptId, ...values });
  return attemptId;
}

/** Enrolls, schedules and submits a bank debit through the product code; no webhook ever arrives. */
async function submitDebit() {
  const tenant = await seedTenant();
  const client = await seedClient(tenant, { mandate: null });
  const invoiceId = await seedInvoice(client);
  const service = await AutopayService.create(tenant);
  await service.enroll(client.profileId, client.methodId, { userId: null, source: 'msp', consentTextVersion: '1' });
  const scheduled = await service.prepareInvoiceAutopay(invoiceId);
  if (!('attemptId' in scheduled)) throw new Error(`Expected a scheduled debit, got ${scheduled.reason}`);
  const intent = {
    id: `pi_${scheduled.attemptId}`, amount: 10000, amount_received: 0, status: 'processing', currency: 'usd',
    payment_method_types: ['us_bank_account'], customer: `cus_${client.profileId}`, payment_method: `pm_${client.methodId}`,
    latest_charge: null, metadata: { tenant_id: tenant, invoice_id: invoiceId, client_id: client.clientId,
      billing_profile_id: client.profileId, autopay_attempt_id: scheduled.attemptId },
  };
  mocks.provider.chargeSavedPaymentMethod.mockResolvedValue({ status: 'processing', paymentIntentId: intent.id });
  mocks.provider.getAutopayIntent.mockResolvedValue(intent);
  await service.executeAttempt(scheduled.attemptId);
  // Turning auto-pay off afterwards must not strand the submitted debit.
  await db('payment_provider_configs').where({ tenant }).update({ settings: { autopayEnabled: false } });
  mocks.provider.chargeSavedPaymentMethod.mockClear();
  return {
    tenant, invoiceId, intent,
    attempt: () => db('invoice_autopay_attempts').where({ tenant, attempt_id: scheduled.attemptId }).first(),
    ledger: () => db('invoice_payments').where({ tenant, invoice_id: invoiceId }),
  };
}

async function hourlyRun() {
  const work = await listAutopayReconcileWork() as Array<{ tenantId: string; invoiceId: string; hasOpenAttempt: boolean }>;
  for (const item of work) await startInvoiceAutopayWorkflow({ tenantId: item.tenantId, invoiceId: item.invoiceId });
  return work;
}

describe('hourly auto-pay reconcile on Citus', () => {
  beforeAll(async () => {
    mocks.db = db = await createTestDbConnection({ runSeeds: false });
    const { rows } = await db.raw(`SELECT logicalrelid::regclass::text AS name, partmethod, colocationid
      FROM pg_dist_partition WHERE logicalrelid = ANY(?::regclass[])`, [[...DISTRIBUTED, 'payment_provider_configs']]);
    const hashed = rows.filter((row: { partmethod: string }) => row.partmethod === 'h');
    expect(hashed.map((row: { name: string }) => row.name).sort()).toEqual(DISTRIBUTED);
    expect(new Set(hashed.map((row: { colocationid: number }) => row.colocationid)).size).toBe(1);
  }, 1_800_000);

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
    vi.stubEnv('NEXTAUTH_SECRET', 'autopay-reconcile-citus-fixture');
    mocks.sendEmail.mockResolvedValue({ success: true });
    mocks.publish.mockResolvedValue(undefined);
    // The tenant list is global: each case starts with no tenant that qualifies.
    await db('invoice_autopay_attempts').del();
    await db('payment_provider_configs').del();
  });

  afterAll(async () => { vi.unstubAllEnvs(); await db?.destroy(); });

  it('lists tenants with auto-pay on or outstanding ACH work, and no others', async () => {
    const enabled = await seedTenant();
    const pendingAch = await seedTenant({ autopayEnabled: false });
    const effectsOnly = await seedTenant({ autopayEnabled: false });
    const disabled = await seedTenant({ autopayEnabled: false });
    await seedTenant({ providerEnabled: false });
    for (const [tenant, values] of [
      [pendingAch, { is_ach: true, status: 'processing' }],
      [effectsOnly, { is_ach: true, status: 'succeeded', ach_effects: { failed: { kind: 'failed', occurredAt: new Date().toISOString() } } }],
      [disabled, { is_ach: true, status: 'succeeded' }],
    ] as const) {
      const client = await seedClient(tenant);
      await seedAttempt(client, await seedInvoice(client), values);
    }
    const create = vi.spyOn(AutopayService, 'create');

    await listAutopayReconcileWork();

    expect(create.mock.calls.map(([tenant]) => tenant).sort()).toEqual([enabled, pendingAch, effectsOnly].sort());
  });

  it('still resumes a protected card debit for a tenant with auto-pay off, and nothing else', async () => {
    const tenant = await seedTenant({ autopayEnabled: false });
    const client = await seedClient(tenant);
    const protectedInvoice = await seedInvoice(client);
    await seedAttempt(client, protectedInvoice, { status: 'processing', submission_pending: true });
    await seedInvoice(client);

    await expect(listAutopayReconcileWork()).resolves.toEqual([
      { tenantId: tenant, invoiceId: protectedInvoice, hasOpenAttempt: true, resumeProtectedAttempt: true },
    ]);
    expect(mocks.logger.error).not.toHaveBeenCalled();
  });

  it('returns exactly the missed and open invoices for a tenant', async () => {
    const tenant = await seedTenant();
    const enrolled = await seedClient(tenant);
    const expected: Array<{ invoiceId: string; hasOpenAttempt: boolean }> = [];
    const missed = (invoiceId: string) => expected.push({ invoiceId, hasOpenAttempt: false });

    missed(await seedInvoice(enrolled));
    missed(await seedInvoice(enrolled, { billing_profile_id: null }));
    missed(await seedInvoice(await seedClient(tenant, { profileActive: false }), { billing_profile_id: null }));
    missed(await seedInvoice(enrolled, { finalized_at: daysAgo(7 - 1 / 24) }));

    // The invoice's own profile wins over the client's enrolled default.
    const otherProfile = randomUUID();
    await db('client_billing_profiles').insert({ tenant, client_id: enrolled.clientId, billing_profile_id: otherProfile,
      name: 'Other', is_default: false });
    await seedInvoice(enrolled, { billing_profile_id: otherProfile });

    await seedInvoice(await seedClient(tenant, { mandate: null }), { billing_profile_id: null });
    await seedInvoice(await seedClient(tenant, { mandate: { authorized_at: new Date() } }));
    await seedInvoice(await seedClient(tenant, { mandate: { is_enabled: false } }));
    await seedInvoice(await seedClient(tenant, { mandate: { authorized_at: null } }));

    // Compared in SQL: PostgreSQL holds microseconds, a JS Date does not.
    const { rows } = await db.raw(`SELECT to_char((now() - interval '1 day') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS') AS base`);
    const finalized = `${rows[0].base}.500000Z`;
    for (const [authorized, included] of [['500000', true], ['499999', true], ['500001', false]] as const) {
      const client = await seedClient(tenant, { mandate: { authorized_at: `${rows[0].base}.${authorized}Z` } });
      const invoiceId = await seedInvoice(client, { finalized_at: finalized });
      if (included) missed(invoiceId);
    }

    for (const status of ['draft', 'paid', 'partially_applied', 'cancelled', 'overdue']) {
      await seedInvoice(enrolled, { status });
    }
    await seedInvoice(enrolled, { finalized_at: null });
    await seedInvoice(enrolled, { finalized_at: daysAgo(8) });
    for (const status of ['succeeded', 'failed', 'requires_action', 'cancelled']) {
      await seedAttempt(enrolled, await seedInvoice(enrolled), { status });
    }
    for (const [status, finalizedAt] of [['scheduled', daysAgo(30)], ['processing', daysAgo(30)], ['scheduled', daysAgo(1)]] as const) {
      const invoiceId = await seedInvoice(enrolled, { finalized_at: finalizedAt });
      await seedAttempt(enrolled, invoiceId, { status });
      expected.push({ invoiceId, hasOpenAttempt: true });
    }

    const work = await (await AutopayService.create(tenant)).listAutopayReconcileWork();

    const byId = (a: { invoiceId: string }, b: { invoiceId: string }) => a.invoiceId.localeCompare(b.invoiceId);
    expect([...work].sort(byId)).toEqual([...expected].sort(byId));
  });

  it('includes older invoices only when an earlier start date is passed', async () => {
    const tenant = await seedTenant();
    const enrolled = await seedClient(tenant);
    const recent = await seedInvoice(enrolled);
    const old = await seedInvoice(enrolled, { finalized_at: daysAgo(8) });
    await seedInvoice(enrolled, { finalized_at: daysAgo(40) });
    const service = await AutopayService.create(tenant);

    expect((await service.listAutopayReconcileWork()).map((item) => item.invoiceId)).toEqual([recent]);
    expect((await service.listAutopayReconcileWork({ finalizedSince: daysAgo(30) })).map((item) => item.invoiceId).sort())
      .toEqual([recent, old].sort());
  });

  /** The production report is plain SQL, so it is held to the service's answer and to Citus itself. */
  function runReport(since?: Date) {
    return execFileSync('psql', ['--csv', ...(since ? ['-v', `since=${since.toISOString()}`] : []),
      '-f', path.resolve(__dirname, '../../../../server/scripts/report-missed-autopay-invoices.sql')], {
      encoding: 'utf8',
      env: { ...process.env, PGHOST: process.env.DB_HOST, PGPORT: process.env.DB_PORT, PGDATABASE: process.env.DB_NAME_SERVER,
        PGUSER: process.env.DB_USER_ADMIN, PGPASSWORD: process.env.DB_PASSWORD_ADMIN },
    });
  }

  it('reports the same missed invoices as the service, and the related cases apart', async () => {
    const tenant = await seedTenant();
    const enrolled = await seedClient(tenant);
    const recent = await seedInvoice(enrolled);
    const old = await seedInvoice(enrolled, { finalized_at: daysAgo(20), billing_profile_id: null });
    const midnight = new Date(new Date(daysAgo(2)).setUTCHours(0, 0, 0, 0));
    const sameDay = await seedInvoice(await seedClient(tenant, { mandate: { authorized_at: new Date(midnight.getTime() + 3_600_000) } }),
      { finalized_at: midnight });
    await seedAttempt(enrolled, await seedInvoice(enrolled), { status: 'processing', is_ach: true, stripe_submission_started_at: new Date() });
    const service = await AutopayService.create(tenant);
    const sections = (output: string) => output.split(/^== \d\. .*$/m).slice(1);
    const missedIds = (section: string) => [recent, old, sameDay].filter((id) => section.includes(id));

    const [week, midnightCases, open, dueAch] = sections(runReport());
    expect(missedIds(week)).toEqual([recent]);
    expect((await service.listAutopayReconcileWork()).filter((item) => !item.hasOpenAttempt).map((item) => item.invoiceId)).toEqual([recent]);
    expect(week).toMatch(new RegExp(`${recent},.*,10000,bank_account,direct,CHARGE,invoice-autopay:${tenant}:${recent}`));
    expect(missedIds(midnightCases)).toEqual([sameDay]);
    expect(open).toContain(`${tenant},processing,t,1,`);
    expect(dueAch).toContain(`${tenant},1`);

    expect(missedIds(sections(runReport(daysAgo(30)))[0])).toEqual([recent, old]);
  });

  it('starts a workflow for a missed invoice', async () => {
    const tenant = await seedTenant();
    const invoiceId = await seedInvoice(await seedClient(tenant));

    await expect(hourlyRun()).resolves.toEqual([{ tenantId: tenant, invoiceId, hasOpenAttempt: false }]);

    expect(mocks.temporal.workflow.start).toHaveBeenCalledExactlyOnceWith('invoiceAutopayWorkflow',
      expect.objectContaining({ workflowId: `invoice-autopay:${tenant}:${invoiceId}` }));
  });

  it('settles a stuck ACH debit for a tenant with auto-pay off, exactly once', async () => {
    const debit = await submitDebit();
    mocks.provider.getAutopayIntent.mockResolvedValue({ ...debit.intent, status: 'succeeded', amount_received: debit.intent.amount });

    await expect(hourlyRun()).resolves.toEqual([]);

    expect(await debit.attempt()).toMatchObject({ status: 'succeeded', ach_effects: {} });
    expect(await debit.ledger()).toHaveLength(1);
    expect(await db('invoices').where({ tenant: debit.tenant, invoice_id: debit.invoiceId }).first()).toMatchObject({ status: 'paid' });

    // Due again straight away: a second run must still add nothing.
    await db('invoice_autopay_attempts').where({ tenant: debit.tenant }).update({ ach_work_after: null });
    await expect(hourlyRun()).resolves.toEqual([]);

    expect(await debit.ledger()).toHaveLength(1);
    expect(mocks.provider.chargeSavedPaymentMethod).not.toHaveBeenCalled();
    expect(mocks.temporal.workflow.start).not.toHaveBeenCalled();
    expect(mocks.logger.warn).not.toHaveBeenCalled();
    expect(mocks.logger.error).not.toHaveBeenCalled();
  });

  it('records a stuck ACH debit that failed and delivers its notice', async () => {
    const debit = await submitDebit();
    mocks.provider.getAutopayIntent.mockResolvedValue({ ...debit.intent, status: 'requires_payment_method',
      last_payment_error: { code: 'insufficient_funds' } });

    await hourlyRun();

    expect(await debit.attempt()).toMatchObject({ status: 'failed', ach_effects: {} });
    expect(await debit.ledger()).toEqual([]);
    expect(mocks.sendEmail).toHaveBeenCalledTimes(1);
    expect(mocks.provider.chargeSavedPaymentMethod).not.toHaveBeenCalled();
    expect(mocks.logger.warn).not.toHaveBeenCalled();
  });

  it('reconciles a claimed ACH notice against the email log', async () => {
    const tenant = await seedTenant({ autopayEnabled: false });
    const client = await seedClient(tenant);
    const attemptId = await seedAttempt(client, await seedInvoice(client), { is_ach: true, status: 'failed',
      ach_effects: { failureNotice: { kind: 'notice', returned: false, claimedAt: daysAgo(1).toISOString() } } });

    await hourlyRun();

    // No log row for the claim: the notice is held for review, never sent twice.
    expect(await db('invoice_autopay_attempts').where({ tenant, attempt_id: attemptId }).first())
      .toMatchObject({ ach_review_at: expect.any(Date) });
    expect(mocks.sendEmail).not.toHaveBeenCalled();
    expect(mocks.logger.warn).not.toHaveBeenCalled();
  });

  it('leaves a debit that is still pending at Stripe alone', async () => {
    const debit = await submitDebit();

    // Still an open attempt with no running workflow, so its workflow is started again.
    await expect(hourlyRun()).resolves.toEqual([{ tenantId: debit.tenant, invoiceId: debit.invoiceId, hasOpenAttempt: true }]);

    expect(await debit.attempt()).toMatchObject({ status: 'processing' });
    expect(await debit.ledger()).toEqual([]);
    expect(mocks.provider.chargeSavedPaymentMethod).not.toHaveBeenCalled();
    expect(mocks.logger.warn).not.toHaveBeenCalled();
  });

  async function threeTenants() {
    const work = [];
    for (let n = 0; n < 3; n++) {
      const tenant = await seedTenant();
      work.push({ tenantId: tenant, invoiceId: await seedInvoice(await seedClient(tenant)), hasOpenAttempt: false });
    }
    return work;
  }
  const sortByTenant = (items: Array<{ tenantId: string }>) => [...items].sort((a, b) => a.tenantId.localeCompare(b.tenantId));

  it.each([
    ['ach', 'reconcileStripeAchWork', 3],
    ['list', 'listAutopayReconcileWork', 2],
  ] as const)('keeps the other tenants when one fails at the %s stage', async (stage, method, returned) => {
    const work = await threeTenants();
    const failing = work[1].tenantId;
    const original = AutopayService.prototype[method] as (this: AutopayService) => Promise<any>;
    vi.spyOn(AutopayService.prototype, method).mockImplementation(async function (this: any) {
      if (this.tenantId === failing) throw Object.assign(new Error('boom'), { code: 'XX000' });
      return original.call(this);
    });

    const result = await listAutopayReconcileWork();

    const expected = returned === 3 ? work : work.filter((item) => item.tenantId !== failing);
    expect(sortByTenant(result as any)).toEqual(sortByTenant(expected));
    expect(mocks.logger.error).toHaveBeenCalledExactlyOnceWith(expect.any(String),
      expect.objectContaining({ tenantId: failing, stage, errorCode: 'XX000', errorMessage: 'boom' }));
  });
});
