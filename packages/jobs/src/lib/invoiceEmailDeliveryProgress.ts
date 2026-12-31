import { getAdminConnection, tenantDb } from '@alga-psa/db';
import type { InvoiceEmailDeliverySummary, InvoiceEmailDeliveryResult } from './jobService';

export function summarizeInvoiceDelivery(results: InvoiceEmailDeliveryResult[]): InvoiceEmailDeliverySummary {
  return {
    results,
    successCount: results.filter(({ status }) => status === 'sent').length,
    pendingCount: results.filter(({ status }) => status === 'pending').length,
    uncertainCount: results.filter(({ status }) => status === 'uncertain').length,
    failureCount: results.filter(({ status }) => status === 'failed').length,
    suppressedCount: results.filter(({ status }) => status === 'suppressed').length,
  };
}

/** A worker may finish before the handler writes its initial batch summary. */
export function mergeInvoiceDeliverySummary(
  current: InvoiceEmailDeliverySummary | undefined,
  initial: InvoiceEmailDeliverySummary,
): InvoiceEmailDeliverySummary {
  if (!current) return initial;
  const recorded = new Map(current.results.map((row) => [row.invoiceId, row]));
  return summarizeInvoiceDelivery(initial.results.map((row) => {
    const latest = recorded.get(row.invoiceId);
    if (!latest?.deliveryAttemptId || latest.deliveryAttemptId !== row.deliveryAttemptId) return row;
    // The original handler may have recorded known acceptance even if the
    // queue couldn't store the receipt and only remembers the dispatch claim.
    return latest.settledByWorker || (latest.status === 'sent' && row.status !== 'sent') ? latest : row;
  }));
}

export async function recordInvoiceDeliverySettlement(
  tenant: string,
  jobId: string,
  result: InvoiceEmailDeliveryResult & { deliveryAttemptId: string },
): Promise<void> {
  const knex = await getAdminConnection();
  await knex.transaction(async (trx) => {
    await trx.raw("SELECT set_config('app.current_tenant', ?, true)", [tenant]);
    const table = tenantDb(trx, tenant).table('jobs');
    const job = await table.clone().where({ job_id: jobId }).forUpdate().first('metadata');
    // The completed job may have expired while the message was queued.
    if (!job) return;
    const metadata = (typeof job.metadata === 'string' ? JSON.parse(job.metadata) : job.metadata) ?? {};
    const results: InvoiceEmailDeliveryResult[] = metadata.deliverySummary?.results ?? [];
    const index = results.findIndex(({ invoiceId }) => invoiceId === result.invoiceId);
    const existing = results[index];
    if (existing && existing.deliveryAttemptId !== result.deliveryAttemptId) return;
    // A terminal settled outcome takes precedence over the dispatch watchdog.
    // Confirmed settlement can supersede a recorded manual reconciliation.
    const alreadySettled = existing?.settledByWorker && existing.status !== 'uncertain';
    const resolvedManualReconciliation = existing?.manualReconciliationReference &&
      result.status === 'sent' && !result.manualReconciliationReference;
    if (alreadySettled && !resolvedManualReconciliation) return;
    if (existing?.status === 'sent' && result.status !== 'sent') return;
    const next = { ...result, settledByWorker: true as const };
    const updated = [...results];
    if (index < 0) updated.push(next);
    else updated[index] = next;
    await table.where({ job_id: jobId }).update({
      metadata: JSON.stringify({ ...metadata, deliverySummary: summarizeInvoiceDelivery(updated) }),
      updated_at: new Date(),
    });
  });
}
