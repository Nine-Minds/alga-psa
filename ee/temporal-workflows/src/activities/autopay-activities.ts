import { ApplicationFailure } from '@temporalio/common';
import { AutopayService } from '@ee/lib/payments/AutopayService';
import { ownerPermitsDirectAutopay, resolveInvoiceCollectionOwner } from '@alga-psa/billing/services/invoiceCollectionOwner';
import { getConnection } from '@alga-psa/db';
import { isHeldForTenantImport, TenantImportActiveError } from '@alga-psa/jobs/lib/migrations/tenantHold';
import { getTemporalClient } from '@ee/lib/temporal/client';

function failValidation(error: unknown): never {
  const message = error instanceof Error ? error.message : String(error);
  if (/does not exist|not found|not configured|not eligible|currency is unsupported/i.test(message)) {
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
  await refuseChargeWhileHeld(input.tenantId);
  return (await AutopayService.create(input.tenantId)).reconcileAttempt(input.attemptId, input.noIntentFound === true);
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

export async function listAutopayReconcileWork() {
  const knex = await getConnection();
  const tenants = await knex('tenants').whereExists(function (this: any) {
    this.select(knex.raw('1')).from('payment_provider_configs as ppc')
      .whereRaw('ppc.tenant = tenants.tenant')
      .where({ 'ppc.provider_type': 'stripe', 'ppc.is_enabled': true })
      .whereRaw("ppc.settings->>'autopayEnabled' = 'true'");
  }).orWhereExists(function (this: any) {
    this.select(knex.raw('1')).from('invoice_autopay_attempts as aa')
      .whereRaw('aa.tenant = tenants.tenant')
      .where({ 'aa.status': 'processing' }).whereNotNull('aa.submission_pending');
  }).select('tenant');
  const results = await Promise.all(tenants.map(async ({ tenant }: { tenant: string }) =>
    await isHeldForTenantImport(knex, tenant) ? []
      : (await AutopayService.create(tenant)).listAutopayReconcileWork().then((items: any[]) => items.map((item) => ({ ...item, tenantId: tenant })))
  ));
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
      throw error;
    }
  }));
  return filtered.filter(Boolean);
}

export async function startInvoiceAutopayWorkflow(input: { tenantId: string; invoiceId: string; resumeProtectedAttempt?: true }): Promise<void> {
  if (!input.resumeProtectedAttempt) {
    const { owner } = await resolveInvoiceCollectionOwner({
      tenantId: input.tenantId,
      invoiceId: input.invoiceId,
      purpose: 'autopay',
      knex: await getConnection(),
    });
    if (!ownerPermitsDirectAutopay(owner)) return;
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
