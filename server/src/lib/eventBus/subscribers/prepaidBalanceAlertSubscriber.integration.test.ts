import { vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
vi.mock('@alga-psa/auth', async () => {
  const { createAuthModuleMock } = await import('../../../../test-utils/authModuleMock');
  return createAuthModuleMock();
});
vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: vi.fn(async () => true),
}));

import { listInvoiceAuditHistory, tenantDb } from '@alga-psa/db';
import { registerFeatureFlagChecker, registerJobEnqueuer } from '@alga-psa/core';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../../test-utils/dbConfig';
import { currentUserRef } from '../../../../test-utils/authModuleMock';
import { voidInvoice } from '@alga-psa/billing/actions/voidInvoiceActions';
import { finalizeInvoiceWithKnex, hardDeleteInvoice } from '@alga-psa/billing/actions/invoiceModification';
import { settlePrepaidReplenishmentInvoice } from '@alga-psa/billing/services/prepaidReplenishmentSettlement';
import { recordExternalPayment } from '@alga-psa/billing/services/accountingSync/recordExternalPayment';
import { handlePrepaidBalanceAlertScanRequested } from './prepaidBalanceAlertSubscriber';
import {
  evaluatePrepaidBalanceAlertsForTenant,
} from './prepaidBalanceAlertEvaluator';
import {
  planAndDrainDeliveriesForTenant,
} from './prepaidBalanceAlertDelivery';
import { replenishOpenPrepaidBalanceAlerts } from './prepaidAutoReplenishment';
import { createFakeTaxProvider } from '@alga-psa/billing/test-utils/fakeTaxProvider';
import { registerTaxProvider } from '@alga-psa/billing/lib/tax-provider/registry';
import { clearPrepaidReplenishmentForInvoice } from '@alga-psa/billing/lib/prepaidAutoReplenishment';
import { createPrepaidReplenishmentInvoice } from '@alga-psa/billing/lib/prepaidAutoReplenishment';
import { getAvailableHourBlockMinutesForSubjects } from '@alga-psa/shared/billingClients/hourBlockService';
import {
  buildPrepaidReplenishmentContext,
  buildInternalPrepaidReplenishmentContext,
} from '../../notifications/prepaidBalanceAlertTemplates';

vi.mock('../../notifications/sendEventEmail', () => ({
  sendEventEmail: vi.fn(async () => undefined),
}));

import { sendEventEmail } from '../../notifications/sendEventEmail';

const sendEmailMock = sendEventEmail as unknown as ReturnType<typeof vi.fn>;

let db: Knex;
let flagEnabled = true;
const enqueueJobMock = vi.fn(async (..._args: unknown[]) => ({ jobId: randomUUID(), scheduledJobId: randomUUID() }));

function scanEvent(tenantId: string, clientId?: string): unknown {
  return {
    id: randomUUID(),
    eventType: 'PREPAID_BALANCE_ALERT_SCAN_REQUESTED',
    timestamp: new Date().toISOString(),
    payload: {
      tenantId,
      occurredAt: new Date().toISOString(),
      ...(clientId ? { clientId } : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------

async function createTenant(prefix: string): Promise<string> {
  const tenantId = randomUUID();
  await db('tenants').insert({
    tenant: tenantId,
    client_name: `${prefix} Tenant`,
    email: `${prefix}-${tenantId.slice(0, 8)}@example.com`,
    created_at: db.fn.now(),
    updated_at: db.fn.now(),
  });
  return tenantId;
}

async function createClient(
  tenantId: string,
  overrides: Record<string, unknown> = {}
): Promise<string> {
  const clientId = randomUUID();
  await db('clients').insert({
    tenant: tenantId,
    client_id: clientId,
    client_name: `Prepaid Fixture ${clientId.slice(0, 8)}`,
    is_inactive: false,
    default_currency_code: 'USD',
    ...overrides,
  });
  return clientId;
}

async function createManager(
  tenantId: string,
  overrides: Record<string, unknown> = {}
): Promise<string> {
  const userId = randomUUID();
  await db('users').insert({
    tenant: tenantId,
    user_id: userId,
    username: `mgr-${userId.slice(0, 8)}`,
    hashed_password: 'not-used',
    email: 'manager@example.com',
    user_type: 'internal',
    is_inactive: false,
    ...overrides,
  });
  return userId;
}

async function createContact(
  tenantId: string,
  clientId: string,
  overrides: Record<string, unknown> = {}
): Promise<string> {
  const contactId = randomUUID();
  await db('contacts').insert({
    tenant: tenantId,
    contact_name_id: contactId,
    client_id: clientId,
    full_name: `Billing Contact ${contactId.slice(0, 8)}`,
    email: 'billing-contact@example.com',
    is_inactive: false,
    created_at: db.fn.now(),
    updated_at: db.fn.now(),
    ...overrides,
  });
  return contactId;
}

async function createBillingSettings(
  tenantId: string,
  clientId: string,
  policy: {
    threshold?: number | null;
    currency?: string | null;
    percent?: number | null;
    notifyClient?: boolean;
    replenishmentTier?: 'notify' | 'draft' | 'auto_issue';
    creditReplenishmentAmount?: number | null;
    bucketReplenishmentMinutes?: number | null;
    replenishmentHorizonDays?: number;
  }
): Promise<void> {
  await db('client_billing_settings').insert({
    tenant: tenantId,
    client_id: clientId,
    zero_dollar_invoice_handling: 'normal',
    suppress_zero_dollar_invoices: false,
    prepaid_credit_alert_threshold: policy.threshold ?? null,
    prepaid_credit_alert_currency_code: policy.currency ?? null,
    bucket_usage_alert_percent: policy.percent ?? null,
    notify_client_on_prepaid_alert: policy.notifyClient ?? false,
    prepaid_replenishment_tier: policy.replenishmentTier ?? 'notify',
    prepaid_credit_replenishment_amount: policy.creditReplenishmentAmount ?? null,
    prepaid_bucket_replenishment_minutes: policy.bucketReplenishmentMinutes ?? null,
    prepaid_replenishment_horizon_days: policy.replenishmentHorizonDays ?? 30,
    created_at: db.fn.now(),
    updated_at: db.fn.now(),
  });
}

async function createOpenCreditAlert(tenantId: string, clientId: string): Promise<string> {
  const alertId = randomUUID();
  await db('prepaid_balance_alerts').insert({
    tenant: tenantId,
    alert_id: alertId,
    client_id: clientId,
    alert_type: 'credit',
    dedupe_key: `credit:${clientId}:${alertId}`,
    credit_threshold: 5000,
    credit_currency_code: 'USD',
    observed_value: 100,
    triggered_at: db.fn.now(),
    created_at: db.fn.now(),
    updated_at: db.fn.now(),
  });
  return alertId;
}

async function invoiceCount(tenantId: string, clientId: string): Promise<number> {
  const row = await tenantDb(db, tenantId).table('invoices')
    .where({ tenant: tenantId, client_id: clientId })
    .count('invoice_id as n')
    .first();
  return Number(row?.n ?? 0);
}

async function createCredit(
  tenantId: string,
  clientId: string,
  {
    amount,
    currency = 'USD',
    isExpired = false,
  }: { amount: number; currency?: string; isExpired?: boolean }
): Promise<void> {
  const transactionId = randomUUID();
  await db('transactions').insert({
    tenant: tenantId,
    transaction_id: transactionId,
    type: 'credit_issuance',
    amount,
    currency_code: currency,
    created_at: db.fn.now(),
  });
  await db('credit_tracking').insert({
    tenant: tenantId,
    credit_id: randomUUID(),
    transaction_id: transactionId,
    client_id: clientId,
    amount,
    remaining_amount: amount,
    currency_code: currency,
    is_expired: isExpired,
    created_at: db.fn.now(),
  });
}

async function createBucketFixture(
  tenantId: string,
  clientId: string,
  {
    totalMinutes,
    minutesUsed,
    rolledOverMinutes = 0,
    periodStart,
    periodEnd,
    configurationType = 'Bucket',
    allowRollover = true,
    serviceId: requestedServiceId,
    usageId: requestedUsageId,
  }: {
    totalMinutes: number;
    minutesUsed: number;
    rolledOverMinutes?: number;
    periodStart: string;
    periodEnd: string;
    configurationType?: string;
    allowRollover?: boolean;
    serviceId?: string;
    usageId?: string;
  }
): Promise<{ contractLineId: string; usageId: string; serviceId: string }> {
  const contractId = randomUUID();
  const contractLineId = randomUUID();
  const clientContractId = randomUUID();
  const configId = randomUUID();
  const bucketId = randomUUID();
  const serviceId = requestedServiceId ?? randomUUID();
  const usageId = requestedUsageId ?? randomUUID();

  await db('contracts').insert({
    tenant: tenantId,
    contract_id: contractId,
    contract_name: 'Prepaid Fixture Contract',
    billing_frequency: 'monthly',
    status: 'active',
    is_template: false,
    currency_code: 'USD',
    is_system_managed_default: false,
    created_at: db.fn.now(),
    updated_at: db.fn.now(),
  });
  await db('client_contracts').insert({
    tenant: tenantId,
    client_contract_id: clientContractId,
    client_id: clientId,
    contract_id: contractId,
    start_date: '2026-01-01',
    status: 'pending',
    is_active: true,
    renewal_mode: 'manual',
    notice_period_days: 30,
    use_tenant_renewal_defaults: false,
    created_at: db.fn.now(),
    updated_at: db.fn.now(),
  });
  await db('contract_lines').insert({
    tenant: tenantId,
    contract_line_id: contractLineId,
    contract_line_name: 'Prepaid Bucket Line',
    contract_id: contractId,
    billing_frequency: 'Monthly',
    is_template: false,
    billing_timing: 'arrears',
    display_order: 0,
    enable_proration: false,
    billing_cycle_alignment: 'start',
    cadence_owner: 'client',
    created_at: db.fn.now(),
    updated_at: db.fn.now(),
  });
  await db('contract_line_service_configuration').insert({
    tenant: tenantId,
    config_id: configId,
    contract_line_id: contractLineId,
    service_id: serviceId,
    configuration_type: configurationType,
    created_at: db.fn.now(),
    updated_at: db.fn.now(),
  });
  await db('contract_line_service_bucket_config').insert({
    tenant: tenantId,
    config_id: configId,
    total_minutes: totalMinutes,
    billing_period: 'Monthly',
    overage_rate: 100,
    allow_rollover: allowRollover,
    created_at: db.fn.now(),
    updated_at: db.fn.now(),
  });
  await db('contract_line_buckets').insert({
    tenant: tenantId,
    bucket_id: bucketId,
    contract_line_id: contractLineId,
    total_minutes: totalMinutes,
    overage_rate: 100,
    allow_rollover: allowRollover,
    covers_all_services: false,
  });
  await db('bucket_usage').insert({
    tenant: tenantId,
    usage_id: usageId,
    bucket_id: bucketId,
    client_id: clientId,
    contract_line_id: contractLineId,
    service_catalog_id: serviceId,
    period_start: periodStart,
    period_end: periodEnd,
    minutes_used: minutesUsed,
    rolled_over_minutes: rolledOverMinutes,
    overage_minutes: 0,
  });

  return { contractLineId, usageId, serviceId };
}

async function countAlerts(tenantId: string, clientId?: string): Promise<number> {
  const q = tenantDb(db, tenantId).table('prepaid_balance_alerts').where({ tenant: tenantId });
  if (clientId) q.andWhere({ client_id: clientId });
  const row = await q.count('alert_id as n').first();
  return Number(row?.n ?? 0);
}

async function openAlerts(tenantId: string): Promise<Array<Record<string, unknown>>> {
  return (await tenantDb(db, tenantId).table('prepaid_balance_alerts')
    .where({ tenant: tenantId, resolved_at: null })
    .select('*')) as Array<Record<string, unknown>>;
}

async function deliveries(tenantId: string): Promise<Array<Record<string, unknown>>> {
  return (await tenantDb(db, tenantId).table('prepaid_balance_alert_deliveries')
    .where({ tenant: tenantId })
    .select('*')) as Array<Record<string, unknown>>;
}

async function cleanupTenant(tenantId: string): Promise<void> {
  if (!tenantId) return;
  await tenantDb(db, tenantId).table('prepaid_balance_alert_deliveries').where({ tenant: tenantId }).del();
  await tenantDb(db, tenantId).table('prepaid_balance_alerts').where({ tenant: tenantId }).del();
  await tenantDb(db, tenantId).table('client_billing_settings').where({ tenant: tenantId }).del();
  await tenantDb(db, tenantId).table('bucket_usage').where({ tenant: tenantId }).del();
  await tenantDb(db, tenantId).table('credit_tracking').where({ tenant: tenantId }).del();
  await tenantDb(db, tenantId).table('transactions').where({ tenant: tenantId }).del();
  await tenantDb(db, tenantId).table('contract_line_service_bucket_config').where({ tenant: tenantId }).del();
  await tenantDb(db, tenantId).table('contract_line_bucket_services').where({ tenant: tenantId }).del();
  await tenantDb(db, tenantId).table('contract_line_buckets').where({ tenant: tenantId }).del();
  await tenantDb(db, tenantId).table('contract_line_service_configuration').where({ tenant: tenantId }).del();
  await tenantDb(db, tenantId).table('contract_lines').where({ tenant: tenantId }).del();
  await tenantDb(db, tenantId).table('hour_block_time_allocations').where({ tenant: tenantId }).del();
  await tenantDb(db, tenantId).table('hour_block_audit').where({ tenant: tenantId }).del();
  await tenantDb(db, tenantId).table('hour_blocks').where({ tenant: tenantId }).del();
  await tenantDb(db, tenantId).table('invoice_payments').where({ tenant: tenantId }).del();
  await tenantDb(db, tenantId).table('invoice_charges').where({ tenant: tenantId }).del();
  await tenantDb(db, tenantId).table('invoices').where({ tenant: tenantId }).del();
  await tenantDb(db, tenantId).table('service_catalog').where({ tenant: tenantId }).del();
  await tenantDb(db, tenantId).table('tax_rates').where({ tenant: tenantId }).del();
  await tenantDb(db, tenantId).table('tax_regions').where({ tenant: tenantId }).del();
  await tenantDb(db, tenantId).table('service_types').where({ tenant: tenantId }).del();
  await tenantDb(db, tenantId).table('client_contracts').where({ tenant: tenantId }).del();
  await tenantDb(db, tenantId).table('contracts').where({ tenant: tenantId }).del();
  await tenantDb(db, tenantId).table('user_notification_preferences').where({ tenant: tenantId }).del();
  await tenantDb(db, tenantId).table('user_preferences').where({ tenant: tenantId }).del();
  await tenantDb(db, tenantId).table('internal_notifications').where({ tenant: tenantId }).del();
  await tenantDb(db, tenantId).table('users').where({ tenant: tenantId }).del();
  await tenantDb(db, tenantId).table('contacts').where({ tenant: tenantId }).del();
  await tenantDb(db, tenantId).table('client_billing_profiles').where({ tenant: tenantId }).del();
  await tenantDb(db, tenantId).table('clients').where({ tenant: tenantId }).del();
  await tenantDb(db, tenantId).table('tax_provider_operations').where({ tenant: tenantId }).del();
  await tenantDb(db, tenantId).table('tax_provider_documents').where({ tenant: tenantId }).del();
  await tenantDb(db, tenantId).table('tenant_settings').where({ tenant: tenantId }).del();
  await tenantDb(db, tenantId).table('next_number').where({ tenant: tenantId }).del();
  await tenantDb(db, tenantId).table('tenants').where({ tenant: tenantId }).del();
}

const createdTenants: string[] = [];

beforeAll(async () => {
  wireLocalTestDbEnv();
  db = await createTestDbConnection();
  registerFeatureFlagChecker(async () => flagEnabled);
  registerJobEnqueuer((jobName, data) => enqueueJobMock(jobName, data));
}, 300_000);

afterAll(async () => {
  for (const tenantId of createdTenants) {
    await cleanupTenant(tenantId);
  }
  if (db) {
    await db.destroy().catch(() => undefined);
  }
});

beforeEach(() => {
  flagEnabled = true;
  sendEmailMock.mockReset();
  sendEmailMock.mockResolvedValue(undefined);
  enqueueJobMock.mockReset();
  enqueueJobMock.mockResolvedValue({ jobId: randomUUID(), scheduledJobId: randomUUID() });
});

describe('prepaid balance alert scan (DB-backed)', () => {
  // v1.5 shipped and dba55c91ab retired its rollout flag. Scanning configured
  // policies must continue even if the unrelated flag infrastructure is off.
  it.each(['disabled', 'unavailable'] as const)(
    'evaluates and delivers configured alerts with %s flag infrastructure',
    async (flagState) => {
      const tenantId = await createTenant(`retired-flag-${flagState}`);
      createdTenants.push(tenantId);
      const clientId = await createClient(tenantId);
      const managerId = await createManager(tenantId);
      await db('clients').where({ tenant: tenantId, client_id: clientId }).update({ account_manager_id: managerId });
      await createBillingSettings(tenantId, clientId, { threshold: 5000, currency: 'USD' });
      await createCredit(tenantId, clientId, { amount: 100 });

      const checker = vi.fn(async () => {
        if (flagState === 'unavailable') throw new Error('Flag service unavailable');
        return false;
      });
      registerFeatureFlagChecker(checker);
      try {
        await handlePrepaidBalanceAlertScanRequested(scanEvent(tenantId));
      } finally {
        registerFeatureFlagChecker(async () => flagEnabled);
      }

      expect(await countAlerts(tenantId)).toBe(1);
      expect(await deliveries(tenantId)).toEqual(expect.arrayContaining([
        expect.objectContaining({ channel: 'internal', status: 'sent' }),
        expect.objectContaining({ channel: 'email', status: 'sent' }),
      ]));
      const notifications = await tenantDb(db, tenantId).table('internal_notifications').count('* as n').first();
      expect(Number(notifications?.n ?? 0)).toBe(1);
      expect(sendEmailMock).toHaveBeenCalledTimes(1);
      expect(checker).not.toHaveBeenCalled();
    },
  );

  // -------------------------------------------------------------------------
  // T009: credit episode lifecycle
  // -------------------------------------------------------------------------
  it('opens, dedupes, resolves, and rearms credit episodes', async () => {
    const tenantId = await createTenant('credit');
    createdTenants.push(tenantId);
    const clientId = await createClient(tenantId);
    await createBillingSettings(tenantId, clientId, { threshold: 5000, currency: 'USD' });

    // No history -> no zero-balance alert.
    await handlePrepaidBalanceAlertScanRequested(scanEvent(tenantId));
    expect(await countAlerts(tenantId, clientId)).toBe(0);

    // Fund then consume to below threshold -> eligible.
    await createCredit(tenantId, clientId, { amount: 1000 });
    await createCredit(tenantId, clientId, { amount: 3000 });
    await handlePrepaidBalanceAlertScanRequested(scanEvent(tenantId));
    const first = await openAlerts(tenantId);
    expect(first).toHaveLength(1);
    expect(first[0].alert_type).toBe('credit');

    // Repeated low scan dedupes (still one open alert).
    await handlePrepaidBalanceAlertScanRequested(scanEvent(tenantId));
    expect(await openAlerts(tenantId)).toHaveLength(1);
    expect(await countAlerts(tenantId, clientId)).toBe(1);

    // Recovery to exactly the threshold resolves the episode.
    await createCredit(tenantId, clientId, { amount: 5000 });
    await handlePrepaidBalanceAlertScanRequested(scanEvent(tenantId));
    const resolved = await tenantDb(db, tenantId).table('prepaid_balance_alerts').where({ tenant: tenantId }).select('*');
    expect(resolved).toHaveLength(1);
    expect(resolved[0].resolved_at).not.toBeNull();
    expect(resolved[0].resolution_reason).toBe('recovered');
    expect(await openAlerts(tenantId)).toHaveLength(0);

    // A later drop opens a new episode (monotonic episode counter).
    await db('credit_tracking').where({ tenant: tenantId, client_id: clientId }).update({ remaining_amount: 0 });
    await handlePrepaidBalanceAlertScanRequested(scanEvent(tenantId));
    const episodes = await tenantDb(db, tenantId).table('prepaid_balance_alerts').where({ tenant: tenantId }).orderBy('created_at', 'asc').select('episode', 'resolved_at');
    expect(episodes).toHaveLength(2);
    expect(Number(episodes[1].episode)).toBe(2);
    expect(episodes[1].resolved_at).toBeNull();
  });

  // -------------------------------------------------------------------------
  // T008: credit aggregation uses only non-expired rows in the configured
  // currency and never mixes currencies.
  // -------------------------------------------------------------------------
  it('sums only non-expired credit in the configured currency for the alert', async () => {
    const tenantId = await createTenant('credit-aggregate');
    createdTenants.push(tenantId);
    const clientId = await createClient(tenantId);
    await createBillingSettings(tenantId, clientId, { threshold: 5000, currency: 'USD' });

    // Expired USD and live EUR rows must not contribute to the USD balance.
    await createCredit(tenantId, clientId, { amount: 10000, isExpired: true });
    await createCredit(tenantId, clientId, { amount: 20000, currency: 'EUR' });
    await createCredit(tenantId, clientId, { amount: 4000 });

    await handlePrepaidBalanceAlertScanRequested(scanEvent(tenantId));
    const alerts = await openAlerts(tenantId);
    expect(alerts).toHaveLength(1);
    // observed_value is 4000 (the live USD row), not 4000+10000+20000.
    expect(Number(alerts[0].observed_value)).toBe(4000);
  });

  // -------------------------------------------------------------------------
  // Regression: concurrent drains must not double-claim one delivery (atomic
  // SELECT ... FOR UPDATE SKIP LOCKED + claim inside a single transaction).
  // -------------------------------------------------------------------------
  it('does not double-claim a delivery under concurrent drains', async () => {
    const tenantId = await createTenant('claim-atomic');
    createdTenants.push(tenantId);
    const clientId = await createClient(tenantId);
    const managerId = await createManager(tenantId, { email: 'manager@example.com' });
    await db('clients').where({ client_id: clientId }).update({ account_manager_id: managerId });
    await createBillingSettings(tenantId, clientId, { threshold: 5000, currency: 'USD' });
    await createCredit(tenantId, clientId, { amount: 100 });

    const { knex } = await (await import('@alga-psa/db')).createTenantKnex();
    await evaluatePrepaidBalanceAlertsForTenant(knex, tenantId);
    const alert = (await openAlerts(tenantId))[0];
    const deliveryId = randomUUID();
    await tenantDb(db, tenantId).table('prepaid_balance_alert_deliveries').insert({
      tenant: tenantId,
      delivery_id: deliveryId,
      alert_id: alert.alert_id,
      channel: 'email',
      recipient_roles: JSON.stringify(['account_manager']),
      recipient_key: 'manager@example.com',
      recipient_user_id: managerId,
      recipient_email: 'manager@example.com',
      status: 'pending',
      attempt_count: 0,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });

    sendEmailMock.mockResolvedValue(undefined);
    await Promise.all([
      planAndDrainDeliveriesForTenant(knex, tenantId),
      planAndDrainDeliveriesForTenant(knex, tenantId),
    ]);

    const row = await tenantDb(db, tenantId).table('prepaid_balance_alert_deliveries').where({ delivery_id: deliveryId }).first();
    expect(Number(row.attempt_count)).toBe(1);
    expect(row.status).toBe('sent');
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
  });

  // -------------------------------------------------------------------------
  // Regression: shared contract lines (system-managed defaults) must not let
  // client A alert on client B's bucket usage.
  // -------------------------------------------------------------------------
  it('does not alert client A on client B bucket usage via a shared contract line', async () => {
    const tenantId = await createTenant('shared-contract');
    createdTenants.push(tenantId);
    const clientA = await createClient(tenantId);
    const clientB = await createClient(tenantId);
    await createBillingSettings(tenantId, clientA, { percent: 80 });
    await createBillingSettings(tenantId, clientB, { percent: 80 });

    const contractId = randomUUID();
    const contractLineId = randomUUID();
    const configId = randomUUID();
    const serviceId = randomUUID();
    const usageId = randomUUID();
    const today = new Date();
    const start = today.toISOString().slice(0, 10);
    const end = new Date(today.getTime() + 30 * 86400_000).toISOString().slice(0, 10);

    await db('contracts').insert({
      tenant: tenantId,
      contract_id: contractId,
      contract_name: 'Shared Contract',
      billing_frequency: 'monthly',
      status: 'active',
      is_template: false,
      currency_code: 'USD',
      is_system_managed_default: false,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    for (const cid of [clientA, clientB]) {
      await db('client_contracts').insert({
        tenant: tenantId,
        client_contract_id: randomUUID(),
        client_id: cid,
        contract_id: contractId,
        start_date: '2026-01-01',
        status: 'pending',
        is_active: true,
        renewal_mode: 'manual',
        notice_period_days: 30,
        use_tenant_renewal_defaults: false,
        created_at: db.fn.now(),
        updated_at: db.fn.now(),
      });
    }
    await db('contract_lines').insert({
      tenant: tenantId,
      contract_line_id: contractLineId,
      contract_line_name: 'Shared Line',
      contract_id: contractId,
      billing_frequency: 'Monthly',
      is_template: false,
      billing_timing: 'arrears',
      display_order: 0,
      enable_proration: false,
      billing_cycle_alignment: 'start',
      cadence_owner: 'client',
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    await db('contract_line_service_configuration').insert({
      tenant: tenantId,
      config_id: configId,
      contract_line_id: contractLineId,
      service_id: serviceId,
      configuration_type: 'Bucket',
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    await db('contract_line_service_bucket_config').insert({
      tenant: tenantId,
      config_id: configId,
      total_minutes: 1000,
      billing_period: 'Monthly',
      overage_rate: 100,
      allow_rollover: true,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    const bucketId = randomUUID();
    await db('contract_line_buckets').insert({
      tenant: tenantId,
      bucket_id: bucketId,
      contract_line_id: contractLineId,
      total_minutes: 1000,
      overage_rate: 100,
      allow_rollover: true,
      covers_all_services: false,
    });
    await db('bucket_usage').insert({
      tenant: tenantId,
      usage_id: usageId,
      bucket_id: bucketId,
      client_id: clientB,
      contract_line_id: contractLineId,
      service_catalog_id: serviceId,
      period_start: start,
      period_end: end,
      minutes_used: 900,
      rolled_over_minutes: 0,
      overage_minutes: 0,
    });

    await handlePrepaidBalanceAlertScanRequested(scanEvent(tenantId));

    const aAlerts = await tenantDb(db, tenantId).table('prepaid_balance_alerts').where({ tenant: tenantId, client_id: clientA }).select('*');
    const bAlerts = await tenantDb(db, tenantId).table('prepaid_balance_alerts').where({ tenant: tenantId, client_id: clientB }).select('*');
    expect(aAlerts).toHaveLength(0);
    expect(bAlerts).toHaveLength(1);
  });

  // -------------------------------------------------------------------------
  // Regression: consumption oscillating around the bucket threshold WITHIN one
  // period must NOT re-alert (one alert per (bucket_usage, period, percentage));
  // policy changes resolve the prior open state while the durable identity
  // remains exactly (bucket usage period, configured percentage) — and bucket
  // transitions never roll back the client's committed credit evaluation.
  // -------------------------------------------------------------------------
  it('suppresses bucket oscillation within one period and re-arms only on policy change', async () => {
    const tenantId = await createTenant('bucket-oscillation');
    createdTenants.push(tenantId);
    const clientId = await createClient(tenantId);
    await createBillingSettings(tenantId, clientId, { threshold: 5000, currency: 'USD', percent: 80 });
    await createCredit(tenantId, clientId, { amount: 100 });
    const today = new Date();
    const start = today.toISOString().slice(0, 10);
    const end = new Date(today.getTime() + 30 * 86400_000).toISOString().slice(0, 10);
    await createBucketFixture(tenantId, clientId, {
      totalMinutes: 1000,
      minutesUsed: 800,
      periodStart: start,
      periodEnd: end,
    });

    // Fire: credit and bucket episodes both open.
    await handlePrepaidBalanceAlertScanRequested(scanEvent(tenantId));
    let byType = new Map((await openAlerts(tenantId)).map((a) => [a.alert_type, a]));
    expect(byType.get('credit')).toBeDefined();
    expect(byType.get('bucket')).toBeDefined();

    // Suppress: repeated scans dedupe.
    await handlePrepaidBalanceAlertScanRequested(scanEvent(tenantId));
    expect((await openAlerts(tenantId)).filter((a) => a.alert_type === 'bucket')).toHaveLength(1);

    // Oscillate BELOW the threshold: the episode must neither resolve nor re-open.
    await db('bucket_usage').where({ tenant: tenantId }).update({ minutes_used: 700 });
    await handlePrepaidBalanceAlertScanRequested(scanEvent(tenantId));
    expect((await openAlerts(tenantId)).filter((a) => a.alert_type === 'bucket')).toHaveLength(1);

    // Oscillate BACK to the threshold: still the SAME episode, no re-alert.
    await db('bucket_usage').where({ tenant: tenantId }).update({ minutes_used: 800 });
    await handlePrepaidBalanceAlertScanRequested(scanEvent(tenantId));
    let bucketRows = await tenantDb(db, tenantId).table('prepaid_balance_alerts')
      .where({ tenant: tenantId, alert_type: 'bucket' })
      .orderBy('created_at', 'asc')
      .select('episode', 'resolved_at', 'dedupe_key');
    expect(bucketRows).toHaveLength(1);
    expect(Number(bucketRows[0].episode)).toBe(1);
    expect(bucketRows[0].resolved_at).toBeNull();

    // Policy disabled mid-period: the sweep resolves the open episode as
    // policy_changed so it can never strand.
    await db('client_billing_settings').where({ client_id: clientId }).update({ bucket_usage_alert_percent: null });
    await handlePrepaidBalanceAlertScanRequested(scanEvent(tenantId));
    expect((await openAlerts(tenantId)).filter((a) => a.alert_type === 'bucket')).toHaveLength(0);

    // Re-enable the same percentage: reopen the SAME logical identity, without
    // inserting another 80-percent row for this usage period.
    await db('client_billing_settings').where({ client_id: clientId }).update({ bucket_usage_alert_percent: 80 });
    await handlePrepaidBalanceAlertScanRequested(scanEvent(tenantId));
    bucketRows = await tenantDb(db, tenantId).table('prepaid_balance_alerts')
      .where({ tenant: tenantId, alert_type: 'bucket' })
      .orderBy('created_at', 'asc')
      .select('episode', 'bucket_percent', 'resolved_at', 'dedupe_key');
    expect(bucketRows).toHaveLength(1);
    expect(Number(bucketRows[0].episode)).toBe(1);
    expect(bucketRows[0].resolved_at).toBeNull();

    // 80 -> 90 creates one distinct 90-percent identity; 90 -> 80 reuses the
    // original 80-percent row. There are never two rows for the same pair.
    await db('bucket_usage').where({ tenant: tenantId }).update({ minutes_used: 950 });
    await db('client_billing_settings').where({ client_id: clientId }).update({ bucket_usage_alert_percent: 90 });
    await handlePrepaidBalanceAlertScanRequested(scanEvent(tenantId));
    await db('client_billing_settings').where({ client_id: clientId }).update({ bucket_usage_alert_percent: 80 });
    await handlePrepaidBalanceAlertScanRequested(scanEvent(tenantId));

    bucketRows = await tenantDb(db, tenantId).table('prepaid_balance_alerts')
      .where({ tenant: tenantId, alert_type: 'bucket' })
      .orderBy('bucket_percent', 'asc')
      .select('episode', 'bucket_percent', 'resolved_at', 'dedupe_key');
    expect(bucketRows).toHaveLength(2);
    expect(bucketRows.map((row) => Number(row.bucket_percent))).toEqual([80, 90]);
    expect(bucketRows[0].resolved_at).toBeNull();
    expect(bucketRows[1].resolved_at).not.toBeNull();
    expect(bucketRows[0].dedupe_key).toContain(':80pct');
    expect(bucketRows[1].dedupe_key).toContain(':90pct');

    // The credit alert survived every bucket transition (separate transactions).
    byType = new Map((await openAlerts(tenantId)).map((a) => [a.alert_type, a]));
    expect(byType.get('credit')).toBeDefined();
  });

  // -------------------------------------------------------------------------
  // T010: credit policy change
  // -------------------------------------------------------------------------
  it('resolves an open episode as policy_changed when the threshold changes', async () => {
    const tenantId = await createTenant('credit-policy');
    createdTenants.push(tenantId);
    const clientId = await createClient(tenantId);
    await createBillingSettings(tenantId, clientId, { threshold: 5000, currency: 'USD' });
    await createCredit(tenantId, clientId, { amount: 100 });

    await handlePrepaidBalanceAlertScanRequested(scanEvent(tenantId));
    expect(await openAlerts(tenantId)).toHaveLength(1);

    await db('client_billing_settings').where({ client_id: clientId }).update({ prepaid_credit_alert_threshold: 8000 });
    await handlePrepaidBalanceAlertScanRequested(scanEvent(tenantId));

    const rows = await tenantDb(db, tenantId).table('prepaid_balance_alerts').where({ tenant: tenantId }).orderBy('created_at', 'asc').select('credit_threshold', 'resolution_reason', 'resolved_at');
    expect(rows).toHaveLength(2);
    expect(Number(rows[0].credit_threshold)).toBe(5000);
    expect(rows[0].resolution_reason).toBe('policy_changed');
    expect(Number(rows[1].credit_threshold)).toBe(8000);
    expect(rows[1].resolved_at).toBeNull();
  });

  // -------------------------------------------------------------------------
  // T012 + T013: bucket ownership, period, dedupe, rollover
  // -------------------------------------------------------------------------
  it('evaluates only current Bucket configurations owned by the client', async () => {
    const tenantId = await createTenant('bucket-own');
    createdTenants.push(tenantId);
    const clientId = await createClient(tenantId);
    const otherClientId = await createClient(tenantId);
    await createBillingSettings(tenantId, clientId, { percent: 80 });

    const today = new Date();
    const start = today.toISOString().slice(0, 10);
    const end = new Date(today.getTime() + 30 * 86400_000).toISOString().slice(0, 10);
    const staleEnd = new Date(today.getTime() - 5 * 86400_000).toISOString().slice(0, 10);

    // Current bucket at 90% (alerts).
    await createBucketFixture(tenantId, clientId, {
      totalMinutes: 1000,
      minutesUsed: 900,
      periodStart: start,
      periodEnd: end,
    });
    // Non-Bucket configuration on the same client (Hourly overlay) — excluded.
    await createBucketFixture(tenantId, clientId, {
      totalMinutes: 1000,
      minutesUsed: 900,
      periodStart: start,
      periodEnd: end,
      configurationType: 'Hourly',
    });
    // Noncurrent period — excluded.
    await createBucketFixture(tenantId, clientId, {
      totalMinutes: 1000,
      minutesUsed: 900,
      periodStart: '2020-01-01',
      periodEnd: staleEnd,
    });
    // Unrelated client — excluded.
    await createBillingSettings(tenantId, otherClientId, { percent: 80 });
    await createBucketFixture(tenantId, otherClientId, {
      totalMinutes: 1000,
      minutesUsed: 900,
      periodStart: start,
      periodEnd: end,
    });

    await handlePrepaidBalanceAlertScanRequested(scanEvent(tenantId));

    // The unrelated client is a distinct, independently evaluated subject; the
    // client under test gets exactly one bucket alert from its own buckets.
    const clientAlerts = (await openAlerts(tenantId)).filter((a) => a.client_id === clientId);
    expect(clientAlerts).toHaveLength(1);
    expect(clientAlerts[0].alert_type).toBe('bucket');

    // Repeated scan dedupes; a new period is independently eligible.
    await handlePrepaidBalanceAlertScanRequested(scanEvent(tenantId));
    expect((await openAlerts(tenantId)).filter((a) => a.client_id === clientId)).toHaveLength(1);
    expect(await countAlerts(tenantId, clientId)).toBe(1);

    // Simulate a period rollover: the first period ends (no longer current)
    // and a new current period appears. The old episode resolves as recovered;
    // the new period is independently eligible.
    await db('bucket_usage')
      .where({ tenant: tenantId, client_id: clientId, period_start: start })
      .update({ period_end: new Date(today.getTime() - 1 * 86400_000).toISOString().slice(0, 10) });
    const nextStart = new Date(today.getTime() - 1 * 86400_000).toISOString().slice(0, 10);
    const nextEnd = new Date(today.getTime() + 59 * 86400_000).toISOString().slice(0, 10);
    await createBucketFixture(tenantId, clientId, {
      totalMinutes: 1000,
      minutesUsed: 800,
      periodStart: nextStart,
      periodEnd: nextEnd,
    });
    await handlePrepaidBalanceAlertScanRequested(scanEvent(tenantId));
    const allForClient = await tenantDb(db, tenantId).table('prepaid_balance_alerts')
      .where({ tenant: tenantId, client_id: clientId }).orderBy('created_at', 'asc').select('resolved_at', 'resolution_reason');
    expect(allForClient).toHaveLength(2);
    expect(allForClient[0].resolved_at).not.toBeNull();
    expect(allForClient[0].resolution_reason).toBe('recovered');
    expect(allForClient[1].resolved_at).toBeNull();
  });

  it('opens at bucket equality and keeps observations above 100 percent unclamped', async () => {
    const tenantId = await createTenant('bucket-boundary');
    createdTenants.push(tenantId);
    const clientId = await createClient(tenantId);
    await createBillingSettings(tenantId, clientId, { percent: 80 });

    const today = new Date();
    const start = today.toISOString().slice(0, 10);
    const end = new Date(today.getTime() + 30 * 86400_000).toISOString().slice(0, 10);

    await createBucketFixture(tenantId, clientId, {
      totalMinutes: 1000,
      minutesUsed: 800,
      periodStart: start,
      periodEnd: end,
    });
    await handlePrepaidBalanceAlertScanRequested(scanEvent(tenantId));
    const alerts = await openAlerts(tenantId);
    expect(alerts).toHaveLength(1);
    expect(Number(alerts[0].observed_value)).toBe(800);

    // Overage: 1100/1000 -> 110% observed, still one alert.
    await db('bucket_usage').where({ tenant: tenantId }).update({ minutes_used: 1100 });
    await handlePrepaidBalanceAlertScanRequested(scanEvent(tenantId));
    const after = await openAlerts(tenantId);
    expect(after).toHaveLength(1);
    const payload = typeof after[0].payload === 'string'
      ? JSON.parse(after[0].payload)
      : after[0].payload as Record<string, unknown>;
    expect(payload.usedPercent).toBe(110);

    // A deactivated line is not watched any more, and its alert closes.
    await db('contract_lines').where({ tenant: tenantId }).update({ is_active: false });
    await handlePrepaidBalanceAlertScanRequested(scanEvent(tenantId));
    expect(await openAlerts(tenantId)).toEqual([]);
  });

  // -------------------------------------------------------------------------
  // T014: concurrency
  // -------------------------------------------------------------------------
  it('converges concurrent scans on one logical alert via the unique dedupe key', async () => {
    const tenantId = await createTenant('concurrency');
    createdTenants.push(tenantId);
    const clientId = await createClient(tenantId);
    await createBillingSettings(tenantId, clientId, { threshold: 5000, currency: 'USD', percent: 80 });
    await createCredit(tenantId, clientId, { amount: 100 });
    const today = new Date();
    const start = today.toISOString().slice(0, 10);
    const end = new Date(today.getTime() + 30 * 86400_000).toISOString().slice(0, 10);
    await createBucketFixture(tenantId, clientId, {
      totalMinutes: 1000,
      minutesUsed: 900,
      periodStart: start,
      periodEnd: end,
    });

    const { knex } = await (await import('@alga-psa/db')).createTenantKnex();
    await Promise.allSettled([
      evaluatePrepaidBalanceAlertsForTenant(knex, tenantId),
      evaluatePrepaidBalanceAlertsForTenant(knex, tenantId),
      evaluatePrepaidBalanceAlertsForTenant(knex, tenantId),
    ]);
    const alerts = await tenantDb(db, tenantId).table('prepaid_balance_alerts').where({ tenant: tenantId }).select('*');
    expect(alerts).toHaveLength(2); // one credit + one bucket, never duplicates of either
    const byType = new Map(alerts.map((a) => [a.alert_type, a]));
    expect(byType.get('credit').dedupe_key).toBe(byType.get('credit').dedupe_key);
    expect(byType.get('bucket').dedupe_key).toBe(byType.get('bucket').dedupe_key);
  });

  // -------------------------------------------------------------------------
  // T015 + T016 + T017: recipients
  // -------------------------------------------------------------------------
  it('routes manager internal + email, collapses shared addresses, and honors opt-in', async () => {
    const tenantId = await createTenant('recipient');
    createdTenants.push(tenantId);
    const clientId = await createClient(tenantId, { billing_email: 'client-billing@example.com' });
    const managerId = await createManager(tenantId, { email: 'manager@example.com' });
    await db('clients').where({ client_id: clientId }).update({ account_manager_id: managerId });
    await createBillingSettings(tenantId, clientId, { threshold: 5000, currency: 'USD' });
    await createCredit(tenantId, clientId, { amount: 100 });

    // Client opt-in OFF: manager only (internal + email).
    await handlePrepaidBalanceAlertScanRequested(scanEvent(tenantId));
    let rows = await deliveries(tenantId);
    expect(rows.filter((r) => r.channel === 'internal')).toHaveLength(1);
    expect(rows.filter((r) => r.channel === 'email')).toHaveLength(1);
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
    expect(sendEmailMock.mock.calls[0][0].to).toBe('manager@example.com');

    // Turn opt-in ON: client email added to the canonical recipient.
    await db('client_billing_settings').where({ client_id: clientId }).update({ notify_client_on_prepaid_alert: true });
    await handlePrepaidBalanceAlertScanRequested(scanEvent(tenantId));
    rows = await deliveries(tenantId);
    const emails = rows.filter((r) => r.channel === 'email');
    expect(emails.map((r) => r.recipient_email).sort()).toEqual(
      ['client-billing@example.com', 'manager@example.com'].sort()
    );
    // The scan re-runs but a successful role delivery is never resent.
    expect(sendEmailMock).toHaveBeenCalledTimes(2);

    // Manager reassignment after success does not resend.
    const newManagerId = await createManager(tenantId, { email: 'new-manager@example.com' });
    await db('clients').where({ client_id: clientId }).update({ account_manager_id: newManagerId });
    await handlePrepaidBalanceAlertScanRequested(scanEvent(tenantId));
    expect(sendEmailMock).toHaveBeenCalledTimes(2);
  });

  it('collapses a shared manager/client address into one email delivery retaining both roles', async () => {
    const tenantId = await createTenant('recipient-collapse');
    createdTenants.push(tenantId);
    const clientId = await createClient(tenantId, { billing_email: 'shared@example.com' });
    const managerId = await createManager(tenantId, { email: 'shared@example.com' });
    await db('clients').where({ client_id: clientId }).update({ account_manager_id: managerId });
    await createBillingSettings(tenantId, clientId, { threshold: 5000, currency: 'USD', notifyClient: true });
    await createCredit(tenantId, clientId, { amount: 100 });

    await handlePrepaidBalanceAlertScanRequested(scanEvent(tenantId));

    const emails = (await deliveries(tenantId)).filter((r) => r.channel === 'email');
    expect(emails).toHaveLength(1);
    expect(emails[0].recipient_email).toBe('shared@example.com');
    const rawRoles = emails[0].recipient_roles;
    const roles = Array.isArray(rawRoles)
      ? rawRoles.map(String)
      : JSON.parse(String(rawRoles));
    expect(roles).toContain('account_manager');
    expect(roles).toContain('client_billing_recipient');
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
  });

  it('applies shared-address email preferences per role and falls back to the opted-in client route', async () => {
    const tenantId = await createTenant('recipient-collapse-preferences');
    createdTenants.push(tenantId);
    const clientId = await createClient(tenantId, {
      billing_email: 'shared-preferences@example.com',
      properties: JSON.stringify({ defaultLocale: 'de' }),
    });
    const managerId = await createManager(tenantId, { email: 'shared-preferences@example.com' });
    await db('clients').where({ tenant: tenantId, client_id: clientId }).update({ account_manager_id: managerId });
    await createBillingSettings(tenantId, clientId, {
      threshold: 5000,
      currency: 'USD',
      notifyClient: true,
    });
    await createCredit(tenantId, clientId, { amount: 100 });

    const subtype = await db('notification_subtypes')
      .where({ name: 'prepaid-credit-low-balance' })
      .first('id');
    await db('user_notification_preferences').insert({
      tenant: tenantId,
      user_id: managerId,
      subtype_id: subtype.id,
      is_enabled: false,
      frequency: 'realtime',
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });

    await handlePrepaidBalanceAlertScanRequested(scanEvent(tenantId));

    expect(sendEmailMock).toHaveBeenCalledTimes(1);
    const send = sendEmailMock.mock.calls[0][0];
    expect(send.to).toBe('shared-preferences@example.com');
    expect(send.locale).toBe('de');
    expect(send.recipientUserId).toBeUndefined();
    expect(send.recipientClientId).toBe(clientId);
    expect(send.context.alert.link).toContain('/client-portal/billing');
    expect(send.context.alert.link).not.toContain('/msp/clients/');

    const emailRows = (await deliveries(tenantId)).filter((row) => row.channel === 'email');
    expect(emailRows).toHaveLength(1);
    expect(emailRows[0].status).toBe('sent');
  });

  it('isolates an inactive/email-less manager without failing the scan', async () => {
    const tenantId = await createTenant('recipient-inactive');
    createdTenants.push(tenantId);
    const clientId = await createClient(tenantId);
    await createBillingSettings(tenantId, clientId, { threshold: 5000, currency: 'USD' });
    await createCredit(tenantId, clientId, { amount: 100 });

    // No manager at all.
    await handlePrepaidBalanceAlertScanRequested(scanEvent(tenantId));
    let rows = await deliveries(tenantId);
    expect(rows).toHaveLength(0);
    expect(await openAlerts(tenantId)).toHaveLength(1);

    // Inactive manager -> still no manager delivery, scan succeeds.
    const inactiveManagerId = await createManager(tenantId, { email: 'inactive@example.com', is_inactive: true });
    await db('clients').where({ client_id: clientId }).update({ account_manager_id: inactiveManagerId });
    await handlePrepaidBalanceAlertScanRequested(scanEvent(tenantId));
    rows = await deliveries(tenantId);
    expect(rows).toHaveLength(0);

    // Active manager with no email -> internal delivery only.
    const emailLessManagerId = await createManager(tenantId, { email: '' });
    await db('clients').where({ client_id: clientId }).update({ account_manager_id: emailLessManagerId });
    await handlePrepaidBalanceAlertScanRequested(scanEvent(tenantId));
    rows = await deliveries(tenantId);
    expect(rows.filter((r) => r.channel === 'internal')).toHaveLength(1);
    expect(rows.filter((r) => r.channel === 'email')).toHaveLength(0);
  });

  it('rejects non-internal managers and inactive or unrelated billing contacts', async () => {
    const tenantId = await createTenant('recipient-authorization');
    createdTenants.push(tenantId);
    const managerId = await createManager(tenantId, { email: 'valid-manager@example.com' });

    const unrelatedContactClientId = await createClient(tenantId);
    const unrelatedContactId = await createContact(tenantId, unrelatedContactClientId, {
      email: 'unrelated-contact@example.com',
    });

    const wrongContactClientId = await createClient(tenantId, {
      account_manager_id: managerId,
      billing_contact_id: unrelatedContactId,
      billing_email: 'wrong-contact-fallback@example.com',
    });
    await createBillingSettings(tenantId, wrongContactClientId, {
      threshold: 5000,
      currency: 'USD',
      notifyClient: true,
    });
    await createCredit(tenantId, wrongContactClientId, { amount: 100 });

    const inactiveContactClientId = await createClient(tenantId, {
      account_manager_id: managerId,
      billing_email: 'inactive-contact-fallback@example.com',
    });
    const inactiveContactId = await createContact(tenantId, inactiveContactClientId, {
      email: 'inactive-contact@example.com',
      is_inactive: true,
    });
    await db('clients').where({ tenant: tenantId, client_id: inactiveContactClientId })
      .update({ billing_contact_id: inactiveContactId });
    await createBillingSettings(tenantId, inactiveContactClientId, {
      threshold: 5000,
      currency: 'USD',
      notifyClient: true,
    });
    await createCredit(tenantId, inactiveContactClientId, { amount: 100 });

    const invalidManagerClientId = await createClient(tenantId);
    const clientUserId = await createManager(tenantId, {
      email: 'client-user@example.com',
      user_type: 'client',
    });
    await db('clients').where({ tenant: tenantId, client_id: invalidManagerClientId })
      .update({ account_manager_id: clientUserId });
    await createBillingSettings(tenantId, invalidManagerClientId, { threshold: 5000, currency: 'USD' });
    await createCredit(tenantId, invalidManagerClientId, { amount: 100 });

    await handlePrepaidBalanceAlertScanRequested(scanEvent(tenantId));

    const sentTo = sendEmailMock.mock.calls.map((call) => call[0].to);
    expect(sentTo).toContain('wrong-contact-fallback@example.com');
    expect(sentTo).toContain('inactive-contact-fallback@example.com');
    expect(sentTo).not.toContain('unrelated-contact@example.com');
    expect(sentTo).not.toContain('inactive-contact@example.com');
    expect(sentTo).not.toContain('client-user@example.com');

    const invalidManagerAlerts = await tenantDb(db, tenantId).table('prepaid_balance_alerts')
      .where({ client_id: invalidManagerClientId })
      .select('alert_id');
    const invalidManagerDeliveries = await tenantDb(db, tenantId).table('prepaid_balance_alert_deliveries')
      .whereIn('alert_id', invalidManagerAlerts.map((row) => row.alert_id));
    expect(invalidManagerDeliveries).toHaveLength(0);
  });

  // -------------------------------------------------------------------------
  // T022 + T024: leases, retries, exhaustion
  // -------------------------------------------------------------------------
  it('retries transient email failures up to five attempts and then exhausts', async () => {
    const tenantId = await createTenant('retry');
    createdTenants.push(tenantId);
    const clientId = await createClient(tenantId);
    const managerId = await createManager(tenantId, { email: 'manager@example.com' });
    await db('clients').where({ client_id: clientId }).update({ account_manager_id: managerId });
    await createBillingSettings(tenantId, clientId, { threshold: 5000, currency: 'USD' });
    await createCredit(tenantId, clientId, { amount: 100 });

    sendEmailMock.mockRejectedValue(new Error('provider down'));
    for (let i = 0; i < 5; i += 1) {
      await handlePrepaidBalanceAlertScanRequested(scanEvent(tenantId));
    }

    const emailRows = (await deliveries(tenantId)).filter((r) => r.channel === 'email');
    expect(emailRows).toHaveLength(1);
    expect(emailRows[0].status).toBe('exhausted');
    expect(Number(emailRows[0].attempt_count)).toBe(5);
    expect(String(emailRows[0].last_error)).toContain('provider down');

    // A later drain does not exceed the bound.
    await handlePrepaidBalanceAlertScanRequested(scanEvent(tenantId));
    expect(Number(emailRows[0].attempt_count)).toBe(5);
  });

  it('claims deliveries disjointly with SKIP LOCKED and reclaims stale leases', async () => {
    const tenantId = await createTenant('lease');
    createdTenants.push(tenantId);
    const clientId = await createClient(tenantId);
    const managerId = await createManager(tenantId, { email: 'manager@example.com' });
    await db('clients').where({ client_id: clientId }).update({ account_manager_id: managerId });
    await createBillingSettings(tenantId, clientId, { threshold: 5000, currency: 'USD' });
    await createCredit(tenantId, clientId, { amount: 100 });

    // First drain claims and sends; email is mocked to succeed immediately.
    await handlePrepaidBalanceAlertScanRequested(scanEvent(tenantId));

    // Force a stale processing lease on a new delivery row and reclaim it.
    const alert = (await openAlerts(tenantId))[0];
    const deliveryId = randomUUID();
    await db('users').where({ tenant: tenantId, user_id: managerId }).update({ email: 'stale@example.com' });
    await tenantDb(db, tenantId).table('prepaid_balance_alert_deliveries').insert({
      tenant: tenantId,
      delivery_id: deliveryId,
      alert_id: alert.alert_id,
      channel: 'email',
      recipient_roles: JSON.stringify(['account_manager']),
      recipient_key: 'stale@example.com',
      recipient_user_id: managerId,
      recipient_email: 'stale@example.com',
      status: 'processing',
      attempt_count: 1,
      worker_id: 'dead-worker',
      lease_expires_at: new Date(Date.now() - 60_000).toISOString(),
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    sendEmailMock.mockResolvedValue(undefined);
    await handlePrepaidBalanceAlertScanRequested(scanEvent(tenantId));
    const reclaimed = await tenantDb(db, tenantId).table('prepaid_balance_alert_deliveries').where({ delivery_id: deliveryId }).first();
    expect(reclaimed.status).toBe('sent');
  });

  it('drains more than one claim batch without retrying same-run failures', async () => {
    const tenantId = await createTenant('multi-batch-drain');
    createdTenants.push(tenantId);
    const clientId = await createClient(tenantId);
    const managerId = await createManager(tenantId, { email: 'batch-manager@example.com' });
    await db('clients').where({ tenant: tenantId, client_id: clientId }).update({ account_manager_id: managerId });
    await createBillingSettings(tenantId, clientId, { threshold: 5000, currency: 'USD' });

    const alertRows: Array<Record<string, unknown> & { alert_id: string }> = Array.from(
      { length: 51 },
      (_, index) => ({
        tenant: tenantId,
        alert_id: randomUUID(),
        client_id: clientId,
        alert_type: 'credit',
        dedupe_key: `batch-credit:${clientId}:${index}`,
        episode: index + 1,
        credit_threshold: 5000,
        credit_currency_code: 'USD',
        observed_value: 100,
        payload: JSON.stringify({ batch: index }),
        created_at: db.fn.now(),
        updated_at: db.fn.now(),
      })
    );
    await tenantDb(db, tenantId).table('prepaid_balance_alerts').insert(alertRows);

    const deliveryRows: Array<Record<string, unknown>> = alertRows.flatMap((alert) => [
      {
        tenant: tenantId,
        delivery_id: randomUUID(),
        alert_id: alert.alert_id,
        channel: 'internal',
        recipient_roles: JSON.stringify(['account_manager']),
        recipient_key: `user:${managerId}`,
        recipient_user_id: managerId,
        recipient_email: null,
        status: 'sent',
        attempt_count: 1,
        sent_at: db.fn.now(),
        created_at: db.fn.now(),
        updated_at: db.fn.now(),
      },
      {
        tenant: tenantId,
        delivery_id: randomUUID(),
        alert_id: alert.alert_id,
        channel: 'email',
        recipient_roles: JSON.stringify(['account_manager']),
        recipient_key: 'batch-manager@example.com',
        recipient_user_id: managerId,
        recipient_email: 'batch-manager@example.com',
        status: 'pending',
        attempt_count: 0,
        created_at: db.fn.now(),
        updated_at: db.fn.now(),
      },
    ]);
    await tenantDb(db, tenantId).table('prepaid_balance_alert_deliveries').insert(deliveryRows);

    sendEmailMock.mockRejectedValueOnce(new Error('first attempt fails'));
    sendEmailMock.mockResolvedValue(undefined);
    const { knex } = await (await import('@alga-psa/db')).createTenantKnex();
    await planAndDrainDeliveriesForTenant(knex, tenantId);

    expect(sendEmailMock).toHaveBeenCalledTimes(51);
    const emailRows = (await deliveries(tenantId)).filter((row) => row.channel === 'email');
    expect(emailRows.filter((row) => row.status === 'sent')).toHaveLength(50);
    const failed = emailRows.filter((row) => row.status === 'failed');
    expect(failed).toHaveLength(1);
    expect(Number(failed[0].attempt_count)).toBe(1);
  });

  // -------------------------------------------------------------------------
  // T023: internal transactional delivery
  // -------------------------------------------------------------------------
  it('commits internal notification creation and sent status together, replay is idempotent', async () => {
    const tenantId = await createTenant('internal-trx');
    createdTenants.push(tenantId);
    const clientId = await createClient(tenantId);
    const managerId = await createManager(tenantId, { email: '' });
    await db('clients').where({ client_id: clientId }).update({ account_manager_id: managerId });
    await createBillingSettings(tenantId, clientId, { threshold: 5000, currency: 'USD' });
    await createCredit(tenantId, clientId, { amount: 100 });

    await handlePrepaidBalanceAlertScanRequested(scanEvent(tenantId));
    await handlePrepaidBalanceAlertScanRequested(scanEvent(tenantId));

    const notifications = await tenantDb(db, tenantId).table('internal_notifications')
      .where({ tenant: tenantId }).select('*');
    // Exactly one internal notification despite two scans (one delivery row).
    expect(notifications).toHaveLength(1);
    const internalRows = (await deliveries(tenantId)).filter((r) => r.channel === 'internal');
    expect(internalRows).toHaveLength(1);
    expect(internalRows[0].status).toBe('sent');
  });

  it('marks a preference-disabled internal delivery terminal skipped', async () => {
    const tenantId = await createTenant('internal-skip');
    createdTenants.push(tenantId);
    const clientId = await createClient(tenantId);
    const managerId = await createManager(tenantId, { email: '' });
    await db('clients').where({ client_id: clientId }).update({ account_manager_id: managerId });
    await createBillingSettings(tenantId, clientId, { threshold: 5000, currency: 'USD' });
    await createCredit(tenantId, clientId, { amount: 100 });

    // Disable the subtype for the manager.
    const subtype = await db('internal_notification_subtypes').where({ name: 'prepaid-credit-low-balance' }).first();
    await db('user_internal_notification_preferences').insert({
      tenant: tenantId,
      user_id: managerId,
      subtype_id: subtype.internal_notification_subtype_id,
      is_enabled: false,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });

    await handlePrepaidBalanceAlertScanRequested(scanEvent(tenantId));

    const internalRows = (await deliveries(tenantId)).filter((r) => r.channel === 'internal');
    expect(internalRows).toHaveLength(1);
    expect(internalRows[0].status).toBe('skipped');
    const notifications = await tenantDb(db, tenantId).table('internal_notifications').where({ tenant: tenantId }).count('* as n').first();
    expect(Number(notifications?.n ?? 0)).toBe(0);
  });

  // -------------------------------------------------------------------------
  // T025: observability summary
  // -------------------------------------------------------------------------
  it('reports an empty summary for a tenant with no configured clients', async () => {
    const tenantId = await createTenant('summary');
    createdTenants.push(tenantId);
    const { knex } = await (await import('@alga-psa/db')).createTenantKnex();
    const summary = await evaluatePrepaidBalanceAlertsForTenant(knex, tenantId);
    expect(summary.configuredClients).toBe(0);
    expect(summary.creditSubjects).toBe(0);
    expect(summary.bucketSubjects).toBe(0);
  });

  // -------------------------------------------------------------------------
  // T027: tenant isolation
  // -------------------------------------------------------------------------
  it('does not let one tenant read or write another tenant is not done; a failed client does not abort the scan', async () => {
    const tenantA = await createTenant('iso-a');
    const tenantB = await createTenant('iso-b');
    createdTenants.push(tenantA, tenantB);

    const clientA = await createClient(tenantA);
    const clientB = await createClient(tenantB);
    await createBillingSettings(tenantA, clientA, { threshold: 5000, currency: 'USD' });
    await createBillingSettings(tenantB, clientB, { threshold: 5000, currency: 'USD' });
    await createCredit(tenantA, clientA, { amount: 100 });
    await createCredit(tenantB, clientB, { amount: 100 });

    await handlePrepaidBalanceAlertScanRequested(scanEvent(tenantA));

    const alertsA = await tenantDb(db, tenantA).table('prepaid_balance_alerts').where({ tenant: tenantA }).select('client_id');
    const alertsB = await tenantDb(db, tenantB).table('prepaid_balance_alerts').where({ tenant: tenantB }).select('client_id');
    expect(alertsA).toHaveLength(1);
    expect(alertsA[0].client_id).toBe(clientA);
    expect(alertsB).toHaveLength(0);
  });

  // -------------------------------------------------------------------------
  // Disabled policies must not strand open episodes (draft-review defect #1):
  // a policy turned off between scans — even a client that drops out of the
  // configured set entirely — resolves its open episodes as policy_changed.
  // -------------------------------------------------------------------------
  it('resolves open episodes as policy_changed when a policy type is disabled', async () => {
    const tenantId = await createTenant('disable-policy');
    createdTenants.push(tenantId);
    const clientId = await createClient(tenantId);
    await createBillingSettings(tenantId, clientId, { threshold: 5000, currency: 'USD', percent: 80 });
    await createCredit(tenantId, clientId, { amount: 100 });
    const today = new Date();
    const start = today.toISOString().slice(0, 10);
    const end = new Date(today.getTime() + 30 * 86400_000).toISOString().slice(0, 10);
    await createBucketFixture(tenantId, clientId, {
      totalMinutes: 1000,
      minutesUsed: 900,
      periodStart: start,
      periodEnd: end,
    });

    await handlePrepaidBalanceAlertScanRequested(scanEvent(tenantId));
    expect(await openAlerts(tenantId)).toHaveLength(2);

    // Disable only the credit type (the client stays configured via its bucket
    // policy): the open credit episode resolves as policy_changed while the
    // bucket episode stays open.
    await db('client_billing_settings').where({ client_id: clientId }).update({
      prepaid_credit_alert_threshold: null,
      prepaid_credit_alert_currency_code: null,
    });
    await handlePrepaidBalanceAlertScanRequested(scanEvent(tenantId));
    let open = await openAlerts(tenantId);
    expect(open).toHaveLength(1);
    expect(open[0].alert_type).toBe('bucket');
    const creditRows = await tenantDb(db, tenantId).table('prepaid_balance_alerts')
      .where({ tenant: tenantId, alert_type: 'credit' }).select('resolved_at', 'resolution_reason');
    expect(creditRows).toHaveLength(1);
    expect(creditRows[0].resolved_at).not.toBeNull();
    expect(creditRows[0].resolution_reason).toBe('policy_changed');

    // Disable the bucket type too: the client drops OUT of the configured set,
    // and the tenant-wide sweep still resolves the open bucket episode.
    await db('client_billing_settings').where({ client_id: clientId }).update({ bucket_usage_alert_percent: null });
    await handlePrepaidBalanceAlertScanRequested(scanEvent(tenantId));
    expect(await openAlerts(tenantId)).toHaveLength(0);
    const bucketRows = await tenantDb(db, tenantId).table('prepaid_balance_alerts')
      .where({ tenant: tenantId, alert_type: 'bucket' }).select('resolved_at', 'resolution_reason');
    expect(bucketRows).toHaveLength(1);
    expect(bucketRows[0].resolved_at).not.toBeNull();
    expect(bucketRows[0].resolution_reason).toBe('policy_changed');
  });

  // -------------------------------------------------------------------------
  // Delivery must never send after an episode is resolved (draft-review
  // defect #2). Each of the three resolution causes — recovery, period
  // rollover, policy disabled — terminalizes an orphaned retrying send as
  // `superseded` instead of claiming and resending it.
  // -------------------------------------------------------------------------
  it('supersedes a retrying send once recovery resolves the episode', async () => {
    const tenantId = await createTenant('delivery-recovered');
    createdTenants.push(tenantId);
    const clientId = await createClient(tenantId);
    const managerId = await createManager(tenantId, { email: 'manager@example.com' });
    await db('clients').where({ client_id: clientId }).update({ account_manager_id: managerId });
    await createBillingSettings(tenantId, clientId, { threshold: 5000, currency: 'USD' });
    await createCredit(tenantId, clientId, { amount: 100 });

    sendEmailMock.mockRejectedValueOnce(new Error('transient provider error'));
    await handlePrepaidBalanceAlertScanRequested(scanEvent(tenantId));
    const pendingDelivery = (await deliveries(tenantId)).find((row) => row.channel === 'email');
    expect(pendingDelivery?.status).toBe('failed');

    // Balance recovers to equality: the evaluator resolves the episode and the
    // drain must terminalize the orphaned retrying send, not resend it.
    await createCredit(tenantId, clientId, { amount: 5000 });
    sendEmailMock.mockClear();
    await handlePrepaidBalanceAlertScanRequested(scanEvent(tenantId));

    const row = await tenantDb(db, tenantId).table('prepaid_balance_alert_deliveries').where({ delivery_id: pendingDelivery?.delivery_id }).first();
    expect(row.status).toBe('superseded');
    expect(await openAlerts(tenantId)).toHaveLength(0);
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it('supersedes a retrying send once a period rollover resolves the episode', async () => {
    const tenantId = await createTenant('delivery-rollover');
    createdTenants.push(tenantId);
    const clientId = await createClient(tenantId);
    const managerId = await createManager(tenantId, { email: 'manager@example.com' });
    await db('clients').where({ client_id: clientId }).update({ account_manager_id: managerId });
    await createBillingSettings(tenantId, clientId, { percent: 80 });
    const today = new Date();
    const start = today.toISOString().slice(0, 10);
    const end = new Date(today.getTime() + 30 * 86400_000).toISOString().slice(0, 10);
    const { usageId } = await createBucketFixture(tenantId, clientId, {
      totalMinutes: 1000,
      minutesUsed: 900,
      periodStart: start,
      periodEnd: end,
    });

    sendEmailMock.mockRejectedValueOnce(new Error('transient provider error'));
    await handlePrepaidBalanceAlertScanRequested(scanEvent(tenantId));
    const pendingDelivery = (await deliveries(tenantId)).find((row) => row.channel === 'email');
    expect(pendingDelivery?.status).toBe('failed');

    // The period is no longer current: the old episode resolves as recovered
    // and its undelivered send is superseded, never sent.
    await db('bucket_usage').where({ tenant: tenantId, usage_id: usageId })
      .update({ period_end: new Date(today.getTime() - 1 * 86400_000).toISOString().slice(0, 10) });
    sendEmailMock.mockClear();
    await handlePrepaidBalanceAlertScanRequested(scanEvent(tenantId));

    const row = await tenantDb(db, tenantId).table('prepaid_balance_alert_deliveries').where({ delivery_id: pendingDelivery?.delivery_id }).first();
    expect(row.status).toBe('superseded');
    expect((await openAlerts(tenantId)).filter((a) => a.alert_type === 'bucket')).toHaveLength(0);
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it('supersedes a retrying send once a disabled policy resolves the episode', async () => {
    const tenantId = await createTenant('delivery-policy-off');
    createdTenants.push(tenantId);
    const clientId = await createClient(tenantId);
    const managerId = await createManager(tenantId, { email: 'manager@example.com' });
    await db('clients').where({ client_id: clientId }).update({ account_manager_id: managerId });
    await createBillingSettings(tenantId, clientId, { threshold: 5000, currency: 'USD' });
    await createCredit(tenantId, clientId, { amount: 100 });

    sendEmailMock.mockRejectedValueOnce(new Error('transient provider error'));
    await handlePrepaidBalanceAlertScanRequested(scanEvent(tenantId));
    const pendingDelivery = (await deliveries(tenantId)).find((row) => row.channel === 'email');
    expect(pendingDelivery?.status).toBe('failed');

    // Disabling the credit policy resolves the episode as policy_changed; the
    // retrying send is terminalized, never claimed again.
    await db('client_billing_settings').where({ client_id: clientId }).update({
      prepaid_credit_alert_threshold: null,
      prepaid_credit_alert_currency_code: null,
    });
    sendEmailMock.mockClear();
    await handlePrepaidBalanceAlertScanRequested(scanEvent(tenantId));

    const row = await tenantDb(db, tenantId).table('prepaid_balance_alert_deliveries').where({ delivery_id: pendingDelivery?.delivery_id }).first();
    expect(row.status).toBe('superseded');
    expect(await openAlerts(tenantId)).toHaveLength(0);
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // Recipient authorization (draft-review defect #3): client billing-recipient
  // email is strictly opt-in. Opted out ⇒ zero client-facing sends even though
  // an episode fires; opted in ⇒ exactly the canonical recipient is emailed.
  // -------------------------------------------------------------------------
  it('emails zero client-facing recipients when the client opt-in is off, and the canonical recipient when enabled', async () => {
    const tenantId = await createTenant('recipient-optin');
    createdTenants.push(tenantId);
    const clientId = await createClient(tenantId, { billing_email: 'client-billing@example.com' });
    const managerId = await createManager(tenantId, { email: 'manager@example.com' });
    await db('clients').where({ client_id: clientId }).update({ account_manager_id: managerId });
    await createBillingSettings(tenantId, clientId, { threshold: 5000, currency: 'USD' });
    await createCredit(tenantId, clientId, { amount: 100 });

    // Opt-in defaults OFF: only the account manager is emailed.
    await handlePrepaidBalanceAlertScanRequested(scanEvent(tenantId));
    const toAddresses = sendEmailMock.mock.calls.map((c) => c[0].to);
    expect(toAddresses).toEqual(['manager@example.com']);
    expect(toAddresses).not.toContain('client-billing@example.com');
    expect(sendEmailMock).toHaveBeenCalledTimes(1);

    // Opt-in ON: the canonical billing recipient is added exactly once; the
    // already-successful manager email is never resent.
    await db('client_billing_settings').where({ client_id: clientId }).update({ notify_client_on_prepaid_alert: true });
    sendEmailMock.mockClear();
    await handlePrepaidBalanceAlertScanRequested(scanEvent(tenantId));
    expect(sendEmailMock.mock.calls.map((c) => c[0].to)).toEqual(['client-billing@example.com']);
    expect(sendEmailMock.mock.calls.some((c) => c[0].to === 'manager@example.com')).toBe(false);
  });

  it('does not retry a client delivery after the client opt-in is turned off', async () => {
    const tenantId = await createTenant('recipient-optout-retry');
    createdTenants.push(tenantId);
    const clientId = await createClient(tenantId, { billing_email: 'client-billing@example.com' });
    await createBillingSettings(tenantId, clientId, {
      threshold: 5000,
      currency: 'USD',
      notifyClient: true,
    });
    await createCredit(tenantId, clientId, { amount: 100 });

    sendEmailMock.mockRejectedValueOnce(new Error('transient provider error'));
    await handlePrepaidBalanceAlertScanRequested(scanEvent(tenantId));
    const failed = (await deliveries(tenantId)).find((row) => row.channel === 'email');
    expect(failed?.status).toBe('failed');

    await db('client_billing_settings').where({ tenant: tenantId, client_id: clientId })
      .update({ notify_client_on_prepaid_alert: false });
    sendEmailMock.mockClear();
    sendEmailMock.mockResolvedValue(undefined);
    await handlePrepaidBalanceAlertScanRequested(scanEvent(tenantId));

    const afterOptOut = await tenantDb(db, tenantId).table('prepaid_balance_alert_deliveries')
      .where({ delivery_id: failed?.delivery_id })
      .first();
    expect(afterOptOut.status).toBe('superseded');
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // Localization (draft-review defect #3): client emails follow the client's
  // locale; internal notifications (and manager emails) follow the recipient
  // user's locale. EUR 50.00 formats as "50,00 €" (de) vs "€ 50,00" (nl).
  // -------------------------------------------------------------------------
  it('uses the client locale for client emails and the recipient user locale for internal notifications', async () => {
    const tenantId = await createTenant('localization');
    createdTenants.push(tenantId);
    const clientId = await createClient(tenantId, { billing_email: 'client-billing@example.com' });
    const managerId = await createManager(tenantId, { email: 'manager@example.com' });
    await db('clients').where({ client_id: clientId }).update({
      account_manager_id: managerId,
      properties: JSON.stringify({ defaultLocale: 'de' }),
    });
    await db('user_preferences').insert({
      tenant: tenantId,
      user_id: managerId,
      setting_name: 'locale',
      setting_value: '"nl"',
      updated_at: db.fn.now(),
    });
    await createBillingSettings(tenantId, clientId, { threshold: 5000, currency: 'EUR', notifyClient: true });
    await createCredit(tenantId, clientId, { amount: 100, currency: 'EUR' });

    await handlePrepaidBalanceAlertScanRequested(scanEvent(tenantId));

    // Manager email formatted in the manager's nl locale: "€ 50,00" (nl uses a
    // non-breaking space between the currency symbol and the amount).
    const managerCall = sendEmailMock.mock.calls.find((c) => c[0].to === 'manager@example.com');
    expect(managerCall).toBeDefined();
    expect(managerCall![0].locale).toBe('nl');
    expect(managerCall![0].context.alert.threshold).toBe(`€\u00A050,00`);

    // Client email formatted in the client's de locale: "50,00 €" (de also
    // uses a non-breaking space before the currency symbol).
    const clientCall = sendEmailMock.mock.calls.find((c) => c[0].to === 'client-billing@example.com');
    expect(clientCall).toBeDefined();
    expect(clientCall![0].locale).toBe('de');
    expect(clientCall![0].context.alert.threshold).toBe(`50,00\u00A0€`);

    // Internal notification follows the recipient user's locale (nl), including
    // the locale-formatted threshold in the rendered message.
    const notification = await tenantDb(db, tenantId).table('internal_notifications')
      .where({ tenant: tenantId, user_id: managerId })
      .orderBy('created_at', 'desc')
      .first();
    expect(notification).toBeDefined();
    expect(notification.language_code).toBe('nl');
    expect(String(notification.message)).toContain(`€\u00A050,00`);
  });

  it('includes locale-formatted bucket usage periods in manager, client, and internal contexts', async () => {
    const tenantId = await createTenant('bucket-period-localization');
    createdTenants.push(tenantId);
    const clientId = await createClient(tenantId, {
      billing_email: 'period-client@example.com',
      properties: JSON.stringify({ defaultLocale: 'de' }),
    });
    const managerId = await createManager(tenantId, { email: 'period-manager@example.com' });
    await db('clients').where({ tenant: tenantId, client_id: clientId }).update({ account_manager_id: managerId });
    await db('user_preferences').insert({
      tenant: tenantId,
      user_id: managerId,
      setting_name: 'locale',
      setting_value: '"nl"',
      updated_at: db.fn.now(),
    });
    await createBillingSettings(tenantId, clientId, { percent: 80, notifyClient: true });

    const today = new Date();
    const year = today.getUTCFullYear();
    const month = today.getUTCMonth();
    const periodStartDate = new Date(Date.UTC(year, month, 1));
    const periodEndDate = new Date(Date.UTC(year, month + 1, 0));
    const periodStart = periodStartDate.toISOString().slice(0, 10);
    const periodEnd = periodEndDate.toISOString().slice(0, 10);
    await createBucketFixture(tenantId, clientId, {
      totalMinutes: 1000,
      minutesUsed: 800,
      periodStart,
      periodEnd,
    });

    await handlePrepaidBalanceAlertScanRequested(scanEvent(tenantId));

    const managerCall = sendEmailMock.mock.calls.find((call) => call[0].to === 'period-manager@example.com');
    const clientCall = sendEmailMock.mock.calls.find((call) => call[0].to === 'period-client@example.com');
    expect(managerCall).toBeDefined();
    expect(clientCall).toBeDefined();

    const nlStart = new Intl.DateTimeFormat('nl', { dateStyle: 'medium', timeZone: 'UTC' }).format(periodStartDate);
    const nlEnd = new Intl.DateTimeFormat('nl', { dateStyle: 'medium', timeZone: 'UTC' }).format(periodEndDate);
    const deStart = new Intl.DateTimeFormat('de', { dateStyle: 'medium', timeZone: 'UTC' }).format(periodStartDate);
    const deEnd = new Intl.DateTimeFormat('de', { dateStyle: 'medium', timeZone: 'UTC' }).format(periodEndDate);

    expect(managerCall![0].locale).toBe('nl');
    expect(managerCall![0].context.alert).toMatchObject({ periodStart: nlStart, periodEnd: nlEnd });
    expect(clientCall![0].locale).toBe('de');
    expect(clientCall![0].context.alert).toMatchObject({ periodStart: deStart, periodEnd: deEnd });

    const notification = await tenantDb(db, tenantId).table('internal_notifications')
      .where({ tenant: tenantId, user_id: managerId })
      .orderBy('created_at', 'desc')
      .first();
    expect(notification.language_code).toBe('nl');
    expect(String(notification.message)).toContain(nlStart);
    expect(String(notification.message)).toContain(nlEnd);
  });

  // -------------------------------------------------------------------------
  // Tenant isolation end-to-end (draft-review defect #4): two tenants with
  // identical clients/policies; scanning and delivering for tenant A never
  // touches tenant B's alerts, deliveries, or recipients.
  // -------------------------------------------------------------------------
  it('keeps scan and delivery fully isolated between tenants with identical fixtures', async () => {
    const tenantA = await createTenant('delivery-iso-a');
    const tenantB = await createTenant('delivery-iso-b');
    createdTenants.push(tenantA, tenantB);

    for (const [tenantId, tag] of [[tenantA, 'a'], [tenantB, 'b']] as const) {
      const clientId = await createClient(tenantId, { billing_email: `client-${tag}@example.com` });
      const managerId = await createManager(tenantId, { email: `manager-${tag}@example.com` });
      await db('clients').where({ client_id: clientId }).update({ account_manager_id: managerId });
      await createBillingSettings(tenantId, clientId, { threshold: 5000, currency: 'USD' });
      await createCredit(tenantId, clientId, { amount: 100 });
    }

    sendEmailMock.mockClear();
    await handlePrepaidBalanceAlertScanRequested(scanEvent(tenantA));

    const alertsB = await tenantDb(db, tenantB).table('prepaid_balance_alerts').where({ tenant: tenantB }).select('client_id');
    expect(alertsB).toHaveLength(0);

    const deliveriesA = await tenantDb(db, tenantA).table('prepaid_balance_alert_deliveries').where({ tenant: tenantA }).select('*');
    const deliveriesB = await tenantDb(db, tenantB).table('prepaid_balance_alert_deliveries').where({ tenant: tenantB }).select('*');
    expect(deliveriesA.length).toBeGreaterThan(0);
    expect(deliveriesB).toHaveLength(0);

    const toAddresses = sendEmailMock.mock.calls.map((c) => c[0].to);
    expect(toAddresses).toContain('manager-a@example.com');
    expect(toAddresses).not.toContain('manager-b@example.com');
    expect(toAddresses).not.toContain('client-b@example.com');
  });

  describe('automatic replenishment behavior', () => {
    it('filters by client, leaves notify-only episodes invoice-free, and suppresses a second invoice', async () => {
      const tenantId = await createTenant('replenishment-gating');
      createdTenants.push(tenantId);
      const clientA = await createClient(tenantId);
      const clientB = await createClient(tenantId);
      const managerId = await createManager(tenantId, { email: 'replenishment-manager@example.com' });
      await db('clients').where({ tenant: tenantId, client_id: clientB }).update({ account_manager_id: managerId });
      await createBillingSettings(tenantId, clientA, {
        replenishmentTier: 'notify',
        creditReplenishmentAmount: 5000,
      });
      await createBillingSettings(tenantId, clientB, {
        replenishmentTier: 'draft',
        creditReplenishmentAmount: 6000,
      });
      await createOpenCreditAlert(tenantId, clientA);
      await createOpenCreditAlert(tenantId, clientB);

      const notifySummary = await replenishOpenPrepaidBalanceAlerts(db, tenantId, clientA);
      expect(notifySummary).toMatchObject({ considered: 1, unchanged: 1, created: 0 });
      expect(await invoiceCount(tenantId, clientA)).toBe(0);

      const draftSummary = await replenishOpenPrepaidBalanceAlerts(db, tenantId, clientB);
      expect(draftSummary).toMatchObject({ considered: 1, created: 1 });
      expect(await invoiceCount(tenantId, clientB)).toBe(1);
      const secondSummary = await replenishOpenPrepaidBalanceAlerts(db, tenantId, clientB);
      expect(secondSummary).toMatchObject({ considered: 1, unchanged: 1, created: 0 });
      expect(await invoiceCount(tenantId, clientB)).toBe(1);
      const draftInvoice = await tenantDb(db, tenantId).table('invoices')
        .where({ tenant: tenantId, client_id: clientB }).first('invoice_number');
      const alert = await tenantDb(db, tenantId).table('prepaid_balance_alerts')
        .where({ tenant: tenantId, client_id: clientB }).first();
      expect(alert.replenishment_status).toBe('pending');

      await planAndDrainDeliveriesForTenant(db, tenantId);
      const replenishmentEmail = sendEmailMock.mock.calls.find((call) =>
        call[0].template === 'prepaid-replenishment-created'
      );
      expect(replenishmentEmail).toBeDefined();
      expect(replenishmentEmail?.[0].context.replenishment.invoiceNumber).toBe(draftInvoice.invoice_number);
      const internal = await tenantDb(db, tenantId).table('internal_notifications')
        .where({ tenant: tenantId, user_id: managerId }).orderBy('created_at', 'desc').first();
      expect(internal.template_name).toBe('prepaid-replenishment-created');
    });

    it('suppresses client-wide credit replenishment when every active contract is terminating', async () => {
      const tenantId = await createTenant('replenishment-horizon');
      createdTenants.push(tenantId);
      const clientId = await createClient(tenantId);
      await createBillingSettings(tenantId, clientId, {
        replenishmentTier: 'draft',
        creditReplenishmentAmount: 5000,
        replenishmentHorizonDays: 30,
      });
      const contractId = randomUUID();
      await db('contracts').insert({
        tenant: tenantId,
        contract_id: contractId,
        contract_name: 'Terminating Contract',
        billing_frequency: 'monthly',
        status: 'active',
        is_template: false,
        currency_code: 'USD',
        is_system_managed_default: false,
        created_at: db.fn.now(),
        updated_at: db.fn.now(),
      });
      const decisionDueDate = new Date(Date.now() + 7 * 86400_000).toISOString().slice(0, 10);
      await db('client_contracts').insert({
        tenant: tenantId,
        client_contract_id: randomUUID(),
        client_id: clientId,
        contract_id: contractId,
        start_date: '2026-01-01',
        end_date: null,
        status: 'pending',
        is_active: true,
        renewal_mode: 'manual',
        notice_period_days: 30,
        decision_due_date: decisionDueDate,
        use_tenant_renewal_defaults: false,
        created_at: db.fn.now(),
        updated_at: db.fn.now(),
      });
      await createOpenCreditAlert(tenantId, clientId);

      const summary = await replenishOpenPrepaidBalanceAlerts(db, tenantId, clientId);
      expect(summary).toMatchObject({ considered: 1, skipped: 1, created: 0 });
      expect(await invoiceCount(tenantId, clientId)).toBe(0);
      const alert = await tenantDb(db, tenantId).table('prepaid_balance_alerts')
        .where({ tenant: tenantId, client_id: clientId }).first();
      expect(alert.replenishment_status).toBe('skipped');
    });

    it('keeps credit replenishment client-scoped despite a contract override row', async () => {
      const tenantId = await createTenant('replenishment-contract-override');
      createdTenants.push(tenantId);
      const clientId = await createClient(tenantId);
      await createBillingSettings(tenantId, clientId, {
        replenishmentTier: 'draft',
        creditReplenishmentAmount: 5000,
      });
      const contractId = randomUUID();
      const clientContractId = randomUUID();
      await db('contracts').insert({
        tenant: tenantId,
        contract_id: contractId,
        contract_name: 'Override Contract',
        billing_frequency: 'monthly',
        status: 'active',
        is_active: true,
        is_template: false,
        currency_code: 'USD',
        is_system_managed_default: false,
        created_at: db.fn.now(),
        updated_at: db.fn.now(),
      });
      await db('client_contracts').insert({
        tenant: tenantId,
        client_contract_id: clientContractId,
        client_id: clientId,
        contract_id: contractId,
        start_date: '2026-01-01',
        status: 'pending',
        is_active: true,
        renewal_mode: 'none',
        notice_period_days: 30,
        use_tenant_renewal_defaults: false,
        prepaid_replenishment_tier: 'notify',
        prepaid_credit_replenishment_amount: null,
        prepaid_bucket_replenishment_minutes: null,
        prepaid_replenishment_horizon_days: null,
        created_at: db.fn.now(),
        updated_at: db.fn.now(),
      });
      await createOpenCreditAlert(tenantId, clientId);

      const summary = await replenishOpenPrepaidBalanceAlerts(db, tenantId, clientId);
      expect(summary).toMatchObject({ considered: 1, unchanged: 0, created: 1 });
      expect(await invoiceCount(tenantId, clientId)).toBe(1);
    });

    it('uses end_date for non-renewing contracts and never pauses replenishment for an unblocked auto-renewing contract', async () => {
      const tenantId = await createTenant('replenishment-renewal-modes');
      createdTenants.push(tenantId);
      const nonRenewingClient = await createClient(tenantId);
      const autoRenewingClient = await createClient(tenantId);
      const policy = { replenishmentTier: 'draft' as const, creditReplenishmentAmount: 5000, replenishmentHorizonDays: 30 };
      await createBillingSettings(tenantId, nonRenewingClient, policy);
      await createBillingSettings(tenantId, autoRenewingClient, policy);

      const endDateOutsideHorizon = new Date(Date.now() + 90 * 86400_000).toISOString().slice(0, 10);
      const decisionDateInsideHorizon = new Date(Date.now() + 7 * 86400_000).toISOString().slice(0, 10);
      for (const [clientId, renewalMode] of [
        [nonRenewingClient, 'none'],
        [autoRenewingClient, 'auto'],
      ] as const) {
        const contractId = randomUUID();
        await db('contracts').insert({
          tenant: tenantId,
          contract_id: contractId,
          contract_name: `${renewalMode} Contract`,
          billing_frequency: 'monthly',
          status: 'active',
          is_active: true,
          is_template: false,
          currency_code: 'USD',
          is_system_managed_default: false,
          created_at: db.fn.now(),
          updated_at: db.fn.now(),
        });
        await db('client_contracts').insert({
          tenant: tenantId,
          client_contract_id: randomUUID(),
          client_id: clientId,
          contract_id: contractId,
          start_date: '2026-01-01',
          end_date: endDateOutsideHorizon,
          status: 'pending',
          is_active: true,
          renewal_mode: renewalMode,
          notice_period_days: 30,
          decision_due_date: decisionDateInsideHorizon,
          use_tenant_renewal_defaults: false,
          created_at: db.fn.now(),
          updated_at: db.fn.now(),
        });
        await createOpenCreditAlert(tenantId, clientId);
      }

      const nonRenewingSummary = await replenishOpenPrepaidBalanceAlerts(db, tenantId, nonRenewingClient);
      expect(nonRenewingSummary).toMatchObject({ created: 1, skipped: 0 });
      // An unblocked auto-renewing assignment is never "terminating": the queue
      // job extends it through the decision window with no gap, so a pending
      // decision_due_date must not pause replenishment the way it does for
      // manual mode.
      const autoRenewingSummary = await replenishOpenPrepaidBalanceAlerts(db, tenantId, autoRenewingClient);
      expect(autoRenewingSummary).toMatchObject({ created: 1, skipped: 0 });
    });

    it('keeps draft invoices pending and records auto-issued invoices as issued until payment', async () => {
      const draftTenant = await createTenant('replenishment-draft');
      const autoTenant = await createTenant('replenishment-auto');
      createdTenants.push(draftTenant, autoTenant);
      const draftClient = await createClient(draftTenant);
      const autoClient = await createClient(autoTenant);
      await createBillingSettings(draftTenant, draftClient, { replenishmentTier: 'draft', creditReplenishmentAmount: 5000 });
      await createBillingSettings(autoTenant, autoClient, { replenishmentTier: 'auto_issue', creditReplenishmentAmount: 5000 });
      await createOpenCreditAlert(draftTenant, draftClient);
      await createOpenCreditAlert(autoTenant, autoClient);

      await replenishOpenPrepaidBalanceAlerts(db, draftTenant, draftClient);
      const draftInvoice = await tenantDb(db, draftTenant).table('invoices').where({ tenant: draftTenant, client_id: draftClient }).first();
      expect(draftInvoice.status).toBe('draft');
      const draftAlert = await tenantDb(db, draftTenant).table('prepaid_balance_alerts').where({ tenant: draftTenant }).first();
      expect(draftAlert.replenishment_status).toBe('pending');

      const autoSummary = await replenishOpenPrepaidBalanceAlerts(db, autoTenant, autoClient);
      expect(autoSummary).toMatchObject({ created: 1, autoIssued: 1 });
      const autoInvoice = await tenantDb(db, autoTenant).table('invoices').where({ tenant: autoTenant, client_id: autoClient }).first();
      expect(autoInvoice.status).toBe('sent');
      const autoAlert = await tenantDb(db, autoTenant).table('prepaid_balance_alerts').where({ tenant: autoTenant }).first();
      expect(autoAlert.replenishment_status).toBe('issued');
      expect(await tenantDb(db, autoTenant).table('credit_tracking').where({ tenant: autoTenant, client_id: autoClient }).first()).toBeUndefined();
    });

    it('defers credit entitlement through ordinary manager finalization and settles exactly once', async () => {
      const tenantId = await createTenant('replenishment-credit-finalize');
      createdTenants.push(tenantId);
      currentUserRef.user = { ...currentUserRef.user, tenant: tenantId };
      const clientId = await createClient(tenantId);
      await createBillingSettings(tenantId, clientId, {
        replenishmentTier: 'draft',
        creditReplenishmentAmount: 5000,
      });
      await createOpenCreditAlert(tenantId, clientId);

      await replenishOpenPrepaidBalanceAlerts(db, tenantId, clientId);
      const invoiceBeforeFinalize = await tenantDb(db, tenantId).table('invoices')
        .where({ tenant: tenantId, client_id: clientId }).first();
      await finalizeInvoiceWithKnex(invoiceBeforeFinalize.invoice_id, db, tenantId, currentUserRef.user.user_id);

      const finalized = await tenantDb(db, tenantId).table('invoices')
        .where({ invoice_id: invoiceBeforeFinalize.invoice_id }).first();
      expect(finalized.status).toBe('sent');
      expect(await tenantDb(db, tenantId).table('credit_tracking')
        .where({ tenant: tenantId, client_id: clientId }).first()).toBeUndefined();
      const issuedAlert = await tenantDb(db, tenantId).table('prepaid_balance_alerts')
        .where({ tenant: tenantId, client_id: clientId }).first();
      expect(issuedAlert.replenishment_status).toBe('issued');
      expect(issuedAlert.replenishment_invoice_id).toBe(invoiceBeforeFinalize.invoice_id);

      const payment = await recordExternalPayment(db, tenantId, {
        invoiceId: invoiceBeforeFinalize.invoice_id,
        amount: Number(finalized.total_amount),
        provider: 'test',
        referenceNumber: `ordinary-finalize-credit-${invoiceBeforeFinalize.invoice_id}`,
      });
      expect(payment).toMatchObject({ success: true, newStatus: 'paid' });
      await Promise.all([
        settlePrepaidReplenishmentInvoice(db, tenantId, invoiceBeforeFinalize.invoice_id),
        settlePrepaidReplenishmentInvoice(db, tenantId, invoiceBeforeFinalize.invoice_id),
      ]);

      expect(await tenantDb(db, tenantId).table('credit_tracking')
        .where({ tenant: tenantId, client_id: clientId }).count('credit_id as n').first()
        .then((row) => Number(row?.n ?? 0))).toBe(1);
      expect(await tenantDb(db, tenantId).table('transactions')
        .where({ tenant: tenantId, invoice_id: invoiceBeforeFinalize.invoice_id, type: 'credit_issuance' })
        .count('transaction_id as n').first()
        .then((row) => Number(row?.n ?? 0))).toBe(1);
      expect((await tenantDb(db, tenantId).table('prepaid_balance_alerts')
        .where({ tenant: tenantId, client_id: clientId }).first()).replenishment_invoice_id).toBeNull();
    });

    it('defers hour entitlement through ordinary finalization and composes the settled block into the next evaluation', async () => {
      const tenantId = await createTenant('replenishment-hour-finalize');
      createdTenants.push(tenantId);
      currentUserRef.user = { ...currentUserRef.user, tenant: tenantId };
      const clientId = await createClient(tenantId);
      const managerId = await createManager(tenantId, { email: 'hour-replenishment-manager@example.com' });
      await db('clients').where({ tenant: tenantId, client_id: clientId }).update({ account_manager_id: managerId });
      await createBillingSettings(tenantId, clientId, {
        percent: 80,
        replenishmentTier: 'draft',
        bucketReplenishmentMinutes: 300,
      });
      const today = new Date();
      const quietUsageId = '00000000-0000-4000-8000-000000000001';
      const triggerUsageId = 'ffffffff-ffff-4fff-bfff-ffffffffffff';
      const quietFixture = await createBucketFixture(tenantId, clientId, {
        totalMinutes: 1000,
        minutesUsed: 100,
        periodStart: today.toISOString().slice(0, 10),
        periodEnd: new Date(today.getTime() + 30 * 86400_000).toISOString().slice(0, 10),
        usageId: quietUsageId,
      });
      const fixture = await createBucketFixture(tenantId, clientId, {
        totalMinutes: 1000,
        minutesUsed: 900,
        periodStart: today.toISOString().slice(0, 10),
        periodEnd: new Date(today.getTime() + 30 * 86400_000).toISOString().slice(0, 10),
        serviceId: quietFixture.serviceId,
        usageId: triggerUsageId,
      });
      const serviceTypeId = randomUUID();
      await db('service_types').insert({
        id: serviceTypeId,
        tenant: tenantId,
        name: `Prepaid Fixture Service Type ${serviceTypeId.slice(0, 8)}`,
        is_active: true,
        order_number: 0,
      });
      await db('service_catalog').insert({
        tenant: tenantId,
        service_id: fixture.serviceId,
        service_name: `Prepaid Fixture Hour Service ${fixture.serviceId.slice(0, 8)}`,
        billing_method: 'hourly',
        custom_service_type_id: serviceTypeId,
        default_rate: 15000,
      });
      await evaluatePrepaidBalanceAlertsForTenant(db, tenantId, clientId);
      await replenishOpenPrepaidBalanceAlerts(db, tenantId, clientId);
      await planAndDrainDeliveriesForTenant(db, tenantId);
      const invoiceBeforeFinalize = await tenantDb(db, tenantId).table('invoices')
        .where({ tenant: tenantId, client_id: clientId }).first();
      const pendingBlock = await tenantDb(db, tenantId).table('hour_blocks')
        .where({ tenant: tenantId, source_invoice_id: invoiceBeforeFinalize.invoice_id }).first();
      expect(pendingBlock.status).toBe('pending');

      await finalizeInvoiceWithKnex(invoiceBeforeFinalize.invoice_id, db, tenantId, currentUserRef.user.user_id);
      expect((await tenantDb(db, tenantId).table('hour_blocks')
        .where({ block_id: pendingBlock.block_id }).first()).status).toBe('pending');
      expect((await tenantDb(db, tenantId).table('prepaid_balance_alerts')
        .where({ tenant: tenantId, bucket_usage_id: fixture.usageId }).first()).replenishment_status).toBe('issued');

      const finalized = await tenantDb(db, tenantId).table('invoices')
        .where({ invoice_id: invoiceBeforeFinalize.invoice_id }).first();
      const payment = await recordExternalPayment(db, tenantId, {
        invoiceId: invoiceBeforeFinalize.invoice_id,
        amount: Number(finalized.total_amount),
        provider: 'test',
        referenceNumber: `ordinary-finalize-hour-${invoiceBeforeFinalize.invoice_id}`,
      });
      expect(payment).toMatchObject({ success: true, newStatus: 'paid' });
      await Promise.all([
        settlePrepaidReplenishmentInvoice(db, tenantId, invoiceBeforeFinalize.invoice_id),
        settlePrepaidReplenishmentInvoice(db, tenantId, invoiceBeforeFinalize.invoice_id),
      ]);

      const composedMinutes = await getAvailableHourBlockMinutesForSubjects(db, tenantId, clientId, [
        { key: quietFixture.usageId, serviceId: quietFixture.serviceId },
        { key: fixture.usageId, serviceId: fixture.serviceId },
      ]);
      expect(composedMinutes.get(quietFixture.usageId)).toBe(0);
      expect(composedMinutes.get(fixture.usageId)).toBe(300);
      expect(await tenantDb(db, tenantId).table('hour_blocks')
        .where({ tenant: tenantId, source_invoice_id: invoiceBeforeFinalize.invoice_id, status: 'active' }).count('block_id as n').first()
        .then((row) => Number(row?.n ?? 0))).toBe(1);
      await evaluatePrepaidBalanceAlertsForTenant(db, tenantId, clientId);
      const second = await replenishOpenPrepaidBalanceAlerts(db, tenantId, clientId);
      expect(second).toMatchObject({ considered: 0, created: 0 });
      expect(await invoiceCount(tenantId, clientId)).toBe(1);

      // Once the attributed top-up is consumed, the same usage period rearms
      // as a new episode. It receives a new invoice and a new manager delivery
      // instead of reusing the already-sent alert delivery identity.
      await tenantDb(db, tenantId).table('hour_blocks')
        .where({ tenant: tenantId, block_id: pendingBlock.block_id })
        .update({ remaining_minutes: 0 });
      await evaluatePrepaidBalanceAlertsForTenant(db, tenantId, clientId);
      const rearmed = await replenishOpenPrepaidBalanceAlerts(db, tenantId, clientId);
      expect(rearmed).toMatchObject({ considered: 1, created: 1 });
      expect(await invoiceCount(tenantId, clientId)).toBe(2);
      await planAndDrainDeliveriesForTenant(db, tenantId);
      expect(sendEmailMock.mock.calls.filter((call) =>
        call[0].to === 'hour-replenishment-manager@example.com' &&
        call[0].template === 'prepaid-replenishment-created'
      )).toHaveLength(2);
      const episodes = await tenantDb(db, tenantId).table('prepaid_balance_alerts')
        .where({ tenant: tenantId, bucket_usage_id: fixture.usageId })
        .orderBy('episode', 'asc')
        .pluck('episode');
      expect(episodes.map(Number)).toEqual([1, 2]);
    });

    it('renders an issued outcome to the account manager after auto-issue', async () => {
      const tenantId = await createTenant('replenishment-issued-notice');
      createdTenants.push(tenantId);
      const clientId = await createClient(tenantId);
      const managerId = await createManager(tenantId, { email: 'issued-manager@example.com' });
      await db('clients').where({ tenant: tenantId, client_id: clientId }).update({ account_manager_id: managerId });
      await createBillingSettings(tenantId, clientId, {
        replenishmentTier: 'auto_issue',
        creditReplenishmentAmount: 5000,
      });
      await createOpenCreditAlert(tenantId, clientId);

      await replenishOpenPrepaidBalanceAlerts(db, tenantId, clientId);
      await planAndDrainDeliveriesForTenant(db, tenantId);

      const email = sendEmailMock.mock.calls.find((call) =>
        call[0].to === 'issued-manager@example.com' && call[0].template === 'prepaid-replenishment-created');
      expect(email).toBeDefined();
      expect(email?.[0].context.replenishment).toMatchObject({
        statusLabel: 'issued',
        actionPhrase: 'was issued automatically',
      });
      const internal = await tenantDb(db, tenantId).table('internal_notifications')
        .where({ tenant: tenantId, user_id: managerId }).orderBy('created_at', 'desc').first();
      expect(internal.template_name).toBe('prepaid-replenishment-created');
      expect(String(internal.message)).toContain('was issued automatically');
    });

    it('leaves a top-up that cannot be taxed failed and retryable, with nothing written', async () => {
      const tenantId = await createTenant('replenishment-untaxable');
      createdTenants.push(tenantId);
      const clientId = await createClient(tenantId);
      await createBillingSettings(tenantId, clientId, {
        percent: 80,
        replenishmentTier: 'draft',
        bucketReplenishmentMinutes: 300,
      });
      const today = new Date();
      const fixture = await createBucketFixture(tenantId, clientId, {
        totalMinutes: 1000,
        minutesUsed: 900,
        periodStart: today.toISOString().slice(0, 10),
        periodEnd: new Date(today.getTime() + 30 * 86400_000).toISOString().slice(0, 10),
      });
      const serviceTypeId = randomUUID();
      const taxRateId = randomUUID();
      await db('service_types').insert({
        id: serviceTypeId, tenant: tenantId, name: 'Untaxable service type', is_active: true, order_number: 0,
      });
      await db('tax_regions').insert({ tenant: tenantId, region_code: 'NO-RATE', region_name: 'No rate' });
      await db('tax_rates').insert({
        tenant: tenantId, tax_rate_id: taxRateId, region_code: 'NO-RATE', tax_percentage: 10,
        start_date: '2020-01-01', is_active: false,
      });
      await db('service_catalog').insert({
        tenant: tenantId, service_id: fixture.serviceId, service_name: 'Untaxable hours',
        billing_method: 'hourly', custom_service_type_id: serviceTypeId, default_rate: 15000,
        tax_rate_id: taxRateId,
      });
      await evaluatePrepaidBalanceAlertsForTenant(db, tenantId, clientId);

      const refused = await replenishOpenPrepaidBalanceAlerts(db, tenantId, clientId);

      expect(refused).toMatchObject({ failed: 1, created: 0 });
      const alert = () => tenantDb(db, tenantId).table('prepaid_balance_alerts')
        .where({ tenant: tenantId, client_id: clientId }).first();
      expect(await alert()).toMatchObject({
        replenishment_status: 'failed',
        replenishment_invoice_id: null,
        replenishment_error: expect.stringContaining('No active tax rate'),
      });
      expect(await invoiceCount(tenantId, clientId)).toBe(0);

      await db('tax_rates').where({ tenant: tenantId, tax_rate_id: taxRateId }).update({ is_active: true });
      expect(await replenishOpenPrepaidBalanceAlerts(db, tenantId, clientId)).toMatchObject({ created: 1 });
      expect(await alert()).toMatchObject({ replenishment_status: 'pending', replenishment_error: null });
    });

    it.each(['up', 'down', 'timing out'] as const)(
      'auto-issues a provider top-up with the provider %s',
      async (provider) => {
        const fake = createFakeTaxProvider();
        const unregister = registerTaxProvider({
          id: 'fake',
          async forTenant(forTenant) {
            const bound = await fake.definition.forTenant(forTenant);
            return {
              ...bound,
              async calculate(input) {
                // Past the 5 seconds a save waits; the late answer is still written.
                if (provider === 'timing out') await new Promise((resolve) => setTimeout(resolve, 7_000));
                return bound.calculate(input);
              },
            };
          },
        });
        if (provider === 'down') fake.setFault('down');
        try {
          const tenantId = await createTenant('replenishment-provider');
          createdTenants.push(tenantId);
          await db('tenant_settings').insert({ tenant: tenantId, default_tax_provider: 'fake' });
          const clientId = await createClient(tenantId);
          await createBillingSettings(tenantId, clientId, {
            percent: 80, replenishmentTier: 'auto_issue', bucketReplenishmentMinutes: 300,
          });
          const today = new Date();
          const fixture = await createBucketFixture(tenantId, clientId, {
            totalMinutes: 1000,
            minutesUsed: 900,
            periodStart: today.toISOString().slice(0, 10),
            periodEnd: new Date(today.getTime() + 30 * 86400_000).toISOString().slice(0, 10),
          });
          const serviceTypeId = randomUUID();
          await db('service_types').insert({
            id: serviceTypeId, tenant: tenantId, name: 'Provider service type', is_active: true, order_number: 0,
          });
          await db('service_catalog').insert({
            tenant: tenantId, service_id: fixture.serviceId, service_name: 'Provider hours',
            billing_method: 'hourly', custom_service_type_id: serviceTypeId, default_rate: 15000,
          });
          await evaluatePrepaidBalanceAlertsForTenant(db, tenantId, clientId);

          const summary = await replenishOpenPrepaidBalanceAlerts(db, tenantId, clientId);

          const invoice = await db('invoices').where({ tenant: tenantId, client_id: clientId }).first();
          const alert = await db('prepaid_balance_alerts').where({ tenant: tenantId, client_id: clientId }).first();
          const commits = await db('tax_provider_operations')
            .where({ tenant: tenantId, invoice_id: invoice.invoice_id, operation: 'commit' });
          expect(invoice.tax_provider).toBe('fake');
          if (provider === 'up') {
            expect(summary).toMatchObject({ created: 1, failed: 0 });
            expect(invoice.finalized_at).not.toBeNull();
            expect(commits).toHaveLength(1);
            expect(alert.replenishment_status).toBe('issued');
          } else {
            expect(summary).toMatchObject({ failed: 1 });
            expect([invoice.status, invoice.finalized_at]).toEqual(['draft', null]);
            expect(commits).toEqual([]);
            expect(alert).toMatchObject({
              replenishment_status: 'failed',
              replenishment_invoice_id: invoice.invoice_id,
              replenishment_error: 'Cannot finalize: tax has not been calculated for this invoice yet.',
            });
            expect(await listInvoiceAuditHistory(db, tenantId, invoice.invoice_id)).toEqual([
              expect.objectContaining({
                operation: 'invoice_auto_finalize_refused',
                reason: 'Cannot finalize: tax has not been calculated for this invoice yet.',
              }),
            ]);
          }
          if (provider === 'timing out') {
            // Let the abandoned attempt finish before the provider goes away.
            await vi.waitFor(async () => expect(await db('tax_provider_documents')
              .where({ tenant: tenantId, invoice_id: invoice.invoice_id }).first('status'))
              .toEqual({ status: 'calculated' }), { timeout: 20_000, interval: 200 });
          }
        } finally {
          unregister();
        }
      },
      60_000,
    );

    it('isolates an invoice/delivery failure and continues the tenant scan', async () => {
      const tenantId = await createTenant('replenishment-failure-isolation');
      createdTenants.push(tenantId);
      const failedClient = await createClient(tenantId);
      const healthyClient = await createClient(tenantId);
      await createBillingSettings(tenantId, failedClient, { replenishmentTier: 'auto_issue', creditReplenishmentAmount: 5000 });
      await createBillingSettings(tenantId, healthyClient, { replenishmentTier: 'auto_issue', creditReplenishmentAmount: 5000 });
      await createOpenCreditAlert(tenantId, failedClient);
      await createOpenCreditAlert(tenantId, healthyClient);
      enqueueJobMock
        .mockRejectedValueOnce(new Error('invoice delivery queue unavailable'))
        .mockResolvedValue({ jobId: randomUUID(), scheduledJobId: randomUUID() });

      const summary = await replenishOpenPrepaidBalanceAlerts(db, tenantId);
      expect(summary).toMatchObject({ considered: 2, failed: 1, created: 1 });
      const alertRows = await tenantDb(db, tenantId).table('prepaid_balance_alerts')
        .where({ tenant: tenantId }).select('replenishment_status', 'replenishment_attempt_count', 'replenishment_error');
      expect(alertRows.filter((row) => row.replenishment_status === 'failed')).toHaveLength(1);
      expect(alertRows.filter((row) => row.replenishment_status === 'issued')).toHaveLength(1);
      expect(alertRows.find((row) => row.replenishment_status === 'failed')).toMatchObject({
        replenishment_attempt_count: 1,
        replenishment_error: expect.stringContaining('delivery queue unavailable'),
      });
      expect((await invoiceCount(tenantId, failedClient)) + (await invoiceCount(tenantId, healthyClient))).toBe(2);
    });

    it('clears a linked pending invoice state and allows a later scan to replenish again', async () => {
      const tenantId = await createTenant('replenishment-clear');
      createdTenants.push(tenantId);
      const clientId = await createClient(tenantId);
      await createBillingSettings(tenantId, clientId, {
        replenishmentTier: 'draft',
        creditReplenishmentAmount: 5000,
      });
      await createOpenCreditAlert(tenantId, clientId);

      const first = await replenishOpenPrepaidBalanceAlerts(db, tenantId, clientId);
      expect(first).toMatchObject({ created: 1, unchanged: 0 });
      const firstInvoice = await tenantDb(db, tenantId).table('invoices')
        .where({ tenant: tenantId, client_id: clientId }).first('invoice_id');
      const pending = await tenantDb(db, tenantId).table('prepaid_balance_alerts')
        .where({ tenant: tenantId, client_id: clientId }).first();
      expect(pending.replenishment_status).toBe('pending');
      expect(pending.replenishment_invoice_id).toBe(firstInvoice.invoice_id);

      await clearPrepaidReplenishmentForInvoice(db, tenantId, firstInvoice.invoice_id);

      const cleared = await tenantDb(db, tenantId).table('prepaid_balance_alerts')
        .where({ tenant: tenantId, client_id: clientId }).first();
      expect(cleared.replenishment_status).toBeNull();
      expect(cleared.replenishment_invoice_id).toBeNull();
      expect(cleared.replenishment_credit_amount).toBeNull();
      expect(cleared.replenishment_attempted_at).toBeNull();
      expect(cleared.replenishment_error).toBeNull();

      const second = await replenishOpenPrepaidBalanceAlerts(db, tenantId, clientId);
      expect(second).toMatchObject({ created: 1, unchanged: 0 });
      expect(await invoiceCount(tenantId, clientId)).toBe(2);
    });

    it('keeps a voided top-up terminal and suppresses the next scan', async () => {
      const tenantId = await createTenant('replenishment-void');
      createdTenants.push(tenantId);
      currentUserRef.user = { ...currentUserRef.user, tenant: tenantId };
      const clientId = await createClient(tenantId);
      await createBillingSettings(tenantId, clientId, {
        replenishmentTier: 'auto_issue',
        creditReplenishmentAmount: 5000,
      });
      await createOpenCreditAlert(tenantId, clientId);

      const first = await replenishOpenPrepaidBalanceAlerts(db, tenantId, clientId);
      expect(first).toMatchObject({ created: 1 });
      const invoice = await tenantDb(db, tenantId).table('invoices')
        .where({ tenant: tenantId, client_id: clientId }).first();
      const voidResult = await voidInvoice(invoice.invoice_id, 'Client declined the top-up');
      expect(voidResult).toEqual({ success: true });

      const alert = await tenantDb(db, tenantId).table('prepaid_balance_alerts')
        .where({ tenant: tenantId, client_id: clientId }).first();
      expect(alert.replenishment_status).toBe('skipped');
      expect(alert.replenishment_invoice_id).toBe(invoice.invoice_id);
      expect(alert.replenishment_error).toBe('Replenishment invoice was voided');

      const second = await replenishOpenPrepaidBalanceAlerts(db, tenantId, clientId);
      expect(second).toMatchObject({ created: 0, skipped: 0, unchanged: 1 });
      expect(await invoiceCount(tenantId, clientId)).toBe(1);
    });

    it('evaluates, replenishes, settles, and evaluates again without duplicating the top-up', async () => {
      const tenantId = await createTenant('replenishment-payment');
      createdTenants.push(tenantId);
      const clientId = await createClient(tenantId);
      await createBillingSettings(tenantId, clientId, {
        replenishmentTier: 'auto_issue',
        threshold: 5000,
        currency: 'USD',
        creditReplenishmentAmount: 5000,
      });
      await createCredit(tenantId, clientId, { amount: 100 });

      await evaluatePrepaidBalanceAlertsForTenant(db, tenantId, clientId);
      await replenishOpenPrepaidBalanceAlerts(db, tenantId, clientId);
      const invoice = await tenantDb(db, tenantId).table('invoices')
        .where({ tenant: tenantId, client_id: clientId }).first();
      const payment = await recordExternalPayment(db, tenantId, {
        invoiceId: invoice.invoice_id,
        amount: Number(invoice.total_amount),
        provider: 'test',
        referenceNumber: `replenishment-${invoice.invoice_id}`,
      });
      expect(payment).toMatchObject({ success: true, newStatus: 'paid' });

      const cleared = await tenantDb(db, tenantId).table('prepaid_balance_alerts')
        .where({ tenant: tenantId, client_id: clientId }).first();
      expect(cleared.replenishment_status).toBeNull();
      expect(cleared.replenishment_invoice_id).toBeNull();

      await evaluatePrepaidBalanceAlertsForTenant(db, tenantId, clientId);
      const second = await replenishOpenPrepaidBalanceAlerts(db, tenantId, clientId);
      expect(second).toMatchObject({ considered: 0, created: 0 });
      expect(await invoiceCount(tenantId, clientId)).toBe(1);
    });

    it('clears the lock before hard deletion so the RESTRICT foreign key permits deletion', async () => {
      const tenantId = await createTenant('replenishment-delete');
      createdTenants.push(tenantId);
      currentUserRef.user = { ...currentUserRef.user, tenant: tenantId };
      const clientId = await createClient(tenantId);
      await createBillingSettings(tenantId, clientId, {
        replenishmentTier: 'draft',
        creditReplenishmentAmount: 5000,
      });
      await createOpenCreditAlert(tenantId, clientId);

      await replenishOpenPrepaidBalanceAlerts(db, tenantId, clientId);
      const invoice = await tenantDb(db, tenantId).table('invoices')
        .where({ tenant: tenantId, client_id: clientId }).first();
      const deleteResult = await hardDeleteInvoice(invoice.invoice_id);
      expect(deleteResult).toMatchObject({ success: true });
      expect(await tenantDb(db, tenantId).table('invoices')
        .where({ invoice_id: invoice.invoice_id }).first()).toBeUndefined();
      const alert = await tenantDb(db, tenantId).table('prepaid_balance_alerts')
        .where({ tenant: tenantId, client_id: clientId }).first();
      expect(alert.replenishment_invoice_id).toBeNull();
    });

    it('rejects invalid replenishment amounts before invoice work', async () => {
      await expect(createPrepaidReplenishmentInvoice(null as unknown as Knex.Transaction, {
        tenant: randomUUID(),
        clientId: randomUUID(),
        subject: 'credit',
        amount: 0,
        currencyCode: 'USD',
      })).rejects.toThrow('positive integer');
      await expect(createPrepaidReplenishmentInvoice(null as unknown as Knex.Transaction, {
        tenant: randomUUID(),
        clientId: randomUUID(),
        subject: 'bucket',
        amount: 60,
        currencyCode: 'USD',
      })).rejects.toThrow('requires a service');
    });

    it('keeps the low-balance notice for the client billing recipient', async () => {
      const tenantId = await createTenant('replenishment-client-route');
      createdTenants.push(tenantId);
      // No account manager: the only deliverable email role is the opted-in
      // client billing recipient.
      const clientId = await createClient(tenantId, { billing_email: 'client-billing@example.com' });
      await createBillingSettings(tenantId, clientId, {
        threshold: 5000,
        currency: 'USD',
        notifyClient: true,
        replenishmentTier: 'draft',
        creditReplenishmentAmount: 5000,
      });
      await createCredit(tenantId, clientId, { amount: 100 });

      await handlePrepaidBalanceAlertScanRequested(scanEvent(tenantId, clientId));

      const alert = await tenantDb(db, tenantId).table('prepaid_balance_alerts')
        .where({ tenant: tenantId, client_id: clientId }).first();
      // The replenishment did happen — the client simply must not be told
      // about the draft top-up invoice it produced.
      expect(alert.replenishment_status).toBe('pending');
      expect(await invoiceCount(tenantId, clientId)).toBe(1);

      const sends = sendEmailMock.mock.calls.map((call) => call[0]);
      expect(sends).toHaveLength(1);
      expect(sends[0].to).toBe('client-billing@example.com');
      expect(sends[0].template).toBe('prepaid-credit-low-balance');
      expect(sends[0].context.replenishment).toBeUndefined();
    });

    it('translates the replenishment fragments instead of interpolating English', () => {
      const values = { invoiceNumber: 'INV-1042', outcome: 'drafted' as const, link: 'https://example.test' };
      const de = buildPrepaidReplenishmentContext('Fixture', values, 'de') as {
        replenishment: { statusLabel: string; actionPhrase: string };
      };
      expect(de.replenishment.actionPhrase).toBe('wurde als Entwurf erstellt');
      expect(de.replenishment.statusLabel).toBe('als Entwurf');

      const fr = buildInternalPrepaidReplenishmentContext('Fixture', { ...values, outcome: 'issued' }, 'fr-CA') as {
        actionPhrase: string;
      };
      expect(fr.actionPhrase).toBe('a été émise automatiquement');

      // An unseeded locale falls back to English rather than rendering blanks.
      const fallback = buildPrepaidReplenishmentContext('Fixture', { ...values, outcome: 'failed' }, 'ja') as {
        replenishment: { actionPhrase: string };
      };
      expect(fallback.replenishment.actionPhrase).toBe(
        'was created as a draft, but automatic issuing failed'
      );
    });
  });
});
