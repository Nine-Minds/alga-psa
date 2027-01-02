import { ApplicationFailure } from '@temporalio/common';
import { AutopayService } from '@ee/lib/payments/AutopayService';
import { isStripeConfigurationRefusal } from '@ee/lib/payments/stripeTenantAccount';
import { ownerPermitsDirectAutopay, resolveInvoiceCollectionOwner } from '@alga-psa/billing/services/invoiceCollectionOwner';
import { getConnection } from '@alga-psa/db';
import logger from '@alga-psa/core/logger';
import type { Knex } from 'knex';
import { isHeldForTenantImport, TenantImportActiveError } from '@alga-psa/jobs/lib/migrations/tenantHold';
import { getTemporalClient } from '@ee/lib/temporal/client';

function failValidation(error: unknown): never {
  const message = error instanceof Error ? error.message : String(error);
  if (isStripeConfigurationRefusal(error) ||
      /does not exist|not found|not configured|not eligible|currency is unsupported/i.test(message)) {
    throw ApplicationFailure.nonRetryable(message, 'AutopayValidationError');
  }
  throw error;
}

/** No charge and no payment request while a full import holds the tenant. The run fails, so the hourly reconcile starts it again after the hold. */
async function refuseChargeWhileHeld(tenantId: string): Promise<void> {
  if (await isHeldForTenantImport(await getConnection(tenantId), tenantId)) throw new TenantImportActiveError();
}

export async function prepareInvoiceAutopay(input: { tenantId: string; invoiceId: string; resumeProtectedAttempt?: true }) {
  await refuseChargeWhileHeld(input.tenantId);
  try { return await (await AutopayService.create(input.tenantId)).prepareInvoiceAutopay(input.invoiceId, input.resumeProtectedAttempt); }
  catch (error) { return failValidation(error); }
}

export async function executeAutopayAttempt(input: { tenantId: string; invoiceId: string; attemptId: string }) {
  await refuseChargeWhileHeld(input.tenantId);
  try { return await (await AutopayService.create(input.tenantId)).executeAttempt(input.attemptId); }
  catch (error) { return failValidation(error); }
}

export async function reconcileAutopayAttempt(input: { tenantId: string; invoiceId: string; attemptId: string; noIntentFound?: boolean }) {
  const service = await AutopayService.create(input.tenantId);
  // Reconciliation may submit a recovered card charge or an unsubmitted bank debit. Reading
  // Stripe for an ordinary attempt is allowed while an import holds the tenant.
  if (await service.hasRecoveredSubmission(input.attemptId)) await refuseChargeWhileHeld(input.tenantId);
  return service.reconcileAttempt(input.attemptId, input.noIntentFound === true);
}

export async function evaluateEnrollmentForInvoice(input: { tenantId: string; invoiceId: string; attemptId: string }) {
  return (await AutopayService.create(input.tenantId)).evaluateEnrollmentForInvoice(input.attemptId);
}

export async function createRetryAttempt(input: { tenantId: string; invoiceId: string; previousAttemptId: string; retryAt: string }) {
  return (await AutopayService.create(input.tenantId)).createRetryAttempt(input.previousAttemptId, input.retryAt);
}

export async function finishAutopayWithFallback(input: { tenantId: string; invoiceId: string; attemptId?: string; reason: string }) {
  await refuseChargeWhileHeld(input.tenantId);
  return (await AutopayService.create(input.tenantId)).finishAutopayWithFallback(input.invoiceId, input.attemptId, input.reason);
}

export async function cancelAutopayAttempt(input: { tenantId: string; invoiceId: string; attemptId: string }) {
  return (await AutopayService.create(input.tenantId)).cancelAttemptById(input.attemptId);
}

type ReconcileStage = 'setup' | 'ach' | 'list';

function errorDetails(error: unknown) {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  return { errorCode: code, errorMessage: typeof message === 'string' ? message : String(error) };
}

/**
 * Tenants with auto-pay on, or with bank debits and effects still outstanding.
 * Cross-tenant reads. `payment_provider_configs` is local on Citus and the other
 * tables are distributed, so each is read on its own and never joined.
 */
async function listAutopayReconcileTenants(knex: Knex): Promise<string[]> {
  const enabled: Array<{ tenant: string }> = await knex('payment_provider_configs')
    .where({ provider_type: 'stripe', is_enabled: true })
    .whereRaw("settings->>'autopayEnabled' = 'true'")
    .distinct('tenant');
  // Independent of the provider config: turning auto-pay off cannot strand a submitted debit.
  const outstandingAch: Array<{ tenant: string }> = await knex('invoice_autopay_attempts')
    .where('is_ach', true)
    .whereRaw("(status = 'processing' OR ach_effects <> '{}'::jsonb)")
    .distinct('tenant');
  const ids = [...new Set([...enabled, ...outstandingAch].map((row) => row.tenant))];
  if (ids.length === 0) return [];
  const tenants: Array<{ tenant: string }> = await knex('tenants').whereIn('tenant', ids).select('tenant');
  return tenants.map((row) => row.tenant);
}

/**
 * Tenants holding a protected card debit, which still needs reconciliation after
 * auto-pay is disabled. Each read joins distributed tables on `tenant` only.
 */
async function listProtectedAttemptTenants(knex: Knex): Promise<string[]> {
  const protectedCardAttempts = () => knex('invoice_autopay_attempts as aa')
    .where({ 'aa.status': 'processing', 'aa.is_ach': false }).distinct('aa.tenant');
  const delegatedAttempts = () => protectedCardAttempts().join('algapay_invoice_delegations as d', (join) => {
    join.on('d.tenant', '=', 'aa.tenant').andOn('d.invoice_id', '=', 'aa.invoice_id');
  });
  const pending: Array<{ tenant: string }> = await protectedCardAttempts().whereNotNull('aa.submission_pending');
  const released: Array<{ tenant: string }> = await delegatedAttempts().whereRaw(`(d.coordination_state->>'initial_credit_resolved' = 'true'
    OR d.coordination_state->>'initial_credit_released_to_direct' = 'true')`);
  const held: Array<{ tenant: string }> = await delegatedAttempts().join('algapay_command_outbox as c', (join) => {
    join.on('c.tenant', '=', 'd.tenant').andOn('c.delegation_id', '=', 'd.delegation_id');
  }).where('c.status', 'held_for_credit');
  const ids = [...new Set([...pending, ...released, ...held].map((row) => row.tenant))];
  if (ids.length === 0) return [];
  const tenants: Array<{ tenant: string }> = await knex('tenants').whereIn('tenant', ids).select('tenant');
  return tenants.map((row) => row.tenant);
}

export async function listAutopayReconcileWork() {
  const knex = await getConnection();
  const enabled = new Set(await listAutopayReconcileTenants(knex));
  // A disabled tenant contributes only its protected attempts.
  const tenants = [...new Set([...enabled, ...await listProtectedAttemptTenants(knex)])];
  let held = 0;
  const failures: unknown[] = [];
  const logFailure = (tenantId: string, stage: ReconcileStage, error: unknown) =>
    logger.error('[autopay-reconcile] Tenant step failed', { tenantId, stage, ...errorDetails(error) });
  const results = await Promise.all(tenants.map(async (tenant) => {
    let stage: ReconcileStage = 'setup';
    try {
      if (await isHeldForTenantImport(knex, tenant)) {
        held += 1;
        return [];
      }
      const service = await AutopayService.create(tenant);
      // ACH recovery reads existing submissions even when the original workflow
      // completed or auto-pay is disabled. This does not start another debit.
      // Its failure must not hide the tenant's missed invoices.
      if (enabled.has(tenant)) {
        try {
          await service.reconcileStripeAchWork();
        } catch (error) {
          logFailure(tenant, 'ach', error);
        }
      }
      stage = 'list';
      return (await service.listAutopayReconcileWork())
        .filter((item) => enabled.has(tenant) || item.resumeProtectedAttempt)
        .map((item) => ({ ...item, tenantId: tenant }));
    } catch (error) {
      failures.push(error);
      logFailure(tenant, stage, error);
      return [];
    }
  }));
  // A query the database rejects fails for every tenant. Reporting success then would hide it.
  if (failures.length > 0 && failures.length === tenants.length - held) {
    throw new Error(`Auto-pay reconcile failed for every attempted tenant (${failures.length})`, { cause: failures[0] });
  }
  const candidates = results.flat();
  const client = await getTemporalClient();
  const filtered = await Promise.all(candidates.map(async (item) => {
    if (!item.hasOpenAttempt) return item;
    try {
      const description = await client.workflow.getHandle(`invoice-autopay:${item.tenantId}:${item.invoiceId}`).describe();
      const status = description.status.name;
      return ['FAILED', 'TERMINATED', 'CANCELLED', 'TIMED_OUT'].includes(status)
        || (item.resumeProtectedAttempt && status === 'COMPLETED') ? item : null;
    } catch (error) {
      if ((error as any)?.name === 'WorkflowNotFoundError') return item;
      // The next hourly run checks this invoice again.
      logger.error('[autopay-reconcile] Could not describe the invoice workflow', {
        tenantId: item.tenantId, invoiceId: item.invoiceId, ...errorDetails(error),
      });
      return null;
    }
  }));
  return filtered.filter(Boolean);
}

export async function startInvoiceAutopayWorkflow(input: { tenantId: string; invoiceId: string; resumeProtectedAttempt?: true }): Promise<void> {
  if (!input.resumeProtectedAttempt) {
    const ownership = await resolveInvoiceCollectionOwner({
      tenantId: input.tenantId,
      invoiceId: input.invoiceId,
      purpose: 'autopay',
      knex: await getConnection(),
    });
    if (!ownerPermitsDirectAutopay(ownership)) return;
  }
  const client = await getTemporalClient();
  try {
    await client.workflow.start('invoiceAutopayWorkflow', {
      workflowId: `invoice-autopay:${input.tenantId}:${input.invoiceId}`,
      taskQueue: 'tenant-workflows',
      args: [input],
      workflowIdReusePolicy: input.resumeProtectedAttempt ? 'ALLOW_DUPLICATE' : 'ALLOW_DUPLICATE_FAILED_ONLY',
    });
  } catch (error) {
    if ((error as any)?.name === 'WorkflowExecutionAlreadyStartedError') return;
    throw error;
  }
}
