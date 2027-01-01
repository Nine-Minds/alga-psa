import { getAdminConnection, tenantDb } from '@alga-psa/db';
import type { Knex } from 'knex';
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

function isTerminalDelivery(result: InvoiceEmailDeliveryResult) {
  return (result.status === 'sent' || result.status === 'failed') &&
    !result.manualReconciliationReference && !result.finalizationPending;
}

export function isEstablishedInvoiceDelivery(result: InvoiceEmailDeliveryResult) {
  return !result.evidenceUnavailable &&
    (result.status === 'sent' || result.status === 'pending' || result.status === 'uncertain');
}

/** A worker may finish before the handler writes its initial batch summary. */
export function mergeInvoiceDeliverySummary(
  current: InvoiceEmailDeliverySummary | undefined,
  initial: InvoiceEmailDeliverySummary,
): InvoiceEmailDeliverySummary {
  if (!current) return initial;
  const recorded = new Map(current.results.map((row) => [row.invoiceId, row]));
  const merged = initial.results.map((row) => {
    const latest = recorded.get(row.invoiceId);
    recorded.delete(row.invoiceId);
    if (!latest) return row;
    const established = isEstablishedInvoiceDelivery(latest);
    const differentAttempt = latest.deliveryAttemptId && row.deliveryAttemptId &&
      latest.deliveryAttemptId !== row.deliveryAttemptId;
    if (differentAttempt) return established || latest.settledByWorker ? latest : row;
    const recordedOutcome = row.progressRecordingFailed ? { ...latest, progressRecordingFailed: true as const } : latest;
    if (latest.settledByWorker && isTerminalDelivery(latest)) return recordedOutcome;
    if (established && row.status === 'failed' && !row.deliveryAttemptId) return recordedOutcome;
    // The original handler may have recorded known acceptance even if the
    // queue couldn't store the receipt and only remembers the dispatch claim.
    if (latest.status === 'sent' && row.status !== 'sent') return recordedOutcome;
    if (latest.settledByWorker && latest.status === 'uncertain' && row.status === 'pending') return recordedOutcome;
    if (established && latest.deliveryAttemptId && !row.deliveryAttemptId) return recordedOutcome;
    return { ...row, invoiceNumber: row.invoiceNumber ?? latest.invoiceNumber };
  });
  return summarizeInvoiceDelivery([...merged, ...recorded.values()]);
}

export async function recordInvoiceDeliverySettlement(
  tenant: string,
  jobId: string,
  result: InvoiceEmailDeliveryResult & { deliveryAttemptId: string },
  steps?: { pdfStep?: string; emailStep?: string },
  transaction?: Knex.Transaction,
): Promise<void> {
  const record = async (trx: Knex.Transaction) => {
    const db = tenantDb(trx, tenant);
    const table = db.table('jobs');
    const job = await table.clone().where({ job_id: jobId }).forUpdate().first('metadata');
    // The completed job may have expired while the message was queued.
    if (!job) return;
    const metadata = (typeof job.metadata === 'string' ? JSON.parse(job.metadata) : job.metadata) ?? {};
    const results: InvoiceEmailDeliveryResult[] = metadata.deliverySummary?.results ?? [];
    const index = results.findIndex(({ invoiceId }) => invoiceId === result.invoiceId);
    const existing = results[index];
    if (existing?.deliveryAttemptId && existing.deliveryAttemptId !== result.deliveryAttemptId) return;
    if (existing?.status === 'sent' && !existing.deliveryAttemptId) return;
    if (existing && ((existing.settledByWorker && isTerminalDelivery(existing) && !isTerminalDelivery(result)) ||
      (existing.status === 'sent' && result.status !== 'sent') ||
      (existing.settledByWorker && existing.status === 'uncertain' && result.status === 'pending'))) return;
    const next = {
      ...result,
      invoiceNumber: result.invoiceNumber || existing?.invoiceNumber,
      ...(existing?.progressRecordingFailed ? { progressRecordingFailed: true as const } : {}),
      ...(result.status !== 'pending' ? { settledByWorker: true as const } : {}),
    };
    const updated = [...results];
    if (index < 0) updated.push(next);
    else updated[index] = next;
    const stepResults = metadata.stepResults?.map((step: Record<string, unknown>) =>
      step.invoiceId === result.invoiceId && 'deliveryOutcome' in step
        ? { ...step, status: result.status === 'failed' ? 'failed' : 'completed',
          deliveryOutcome: result.status, deliveryStatus: result.status,
          deliveryAttemptId: result.deliveryAttemptId, finalizationPending: result.finalizationPending,
          manualReconciliationReference: result.manualReconciliationReference, guidance: result.guidance }
        : step);
    await table.where({ job_id: jobId }).update({
      metadata: JSON.stringify({ ...metadata, ...(stepResults ? { stepResults } : {}), deliverySummary: summarizeInvoiceDelivery(updated) }),
      updated_at: new Date(),
    });
    for (const [step, isEmail] of [[steps?.pdfStep, false], [steps?.emailStep, true]] as const) {
      if (!step) continue;
      const details = db.table('job_details').where({ job_id: jobId, step_name: step })
        .whereRaw("metadata->>'invoiceId' = ?", [result.invoiceId]);
      const detailMetadata = {
        invoiceId: result.invoiceId,
        deliveryAttemptId: result.deliveryAttemptId,
        deliverySettled: isTerminalDelivery(result),
        ...(isEmail ? {
          deliveryOutcome: result.status,
          deliveryStatus: result.status,
          finalizationPending: result.finalizationPending ?? null,
          guidance: result.guidance ?? null,
          manualReconciliationReference: result.manualReconciliationReference ?? null,
        } : {}),
      };
      const detailData = JSON.stringify(detailMetadata);
      const values = {
        status: isEmail && result.status === 'failed' ? 'failed' : 'completed',
        metadata: detailData,
        result: detailData,
        processed_at: new Date(),
      };
      if (!await details.update({
        ...values,
        metadata: trx.raw("coalesce(metadata::jsonb, '{}'::jsonb) || ?::jsonb", [detailData]),
        result: trx.raw("coalesce(result::jsonb, '{}'::jsonb) || ?::jsonb", [detailData]),
      })) {
        await db.table('job_details').insert({ tenant, job_id: jobId, step_name: step, ...values });
      }
    }
  };
  if (transaction) return record(transaction);
  const knex = await getAdminConnection();
  await knex.transaction(record);
}
