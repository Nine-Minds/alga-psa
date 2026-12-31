import type { InvoiceEmailDeliveryResult } from '@alga-psa/jobs';
import { isDefinitivelyUnsent } from './pdfGenerationService';
import type { PreparedPdfSendResult } from './pdfDeliverySettlement';

type DeliveryEvidence = Pick<PreparedPdfSendResult,
  'success' | 'queued' | 'metadata' | 'deliveryAttemptId' | 'finalizationPending' | 'manualReconciliationReference'>;

type DeliveryOutcome = Pick<InvoiceEmailDeliveryResult,
  'status' | 'deliveryAttemptId' | 'finalizationPending' | 'manualReconciliationReference'>;

export function mapInvoiceDeliveryOutcome(
  evidence: DeliveryEvidence & { suppressed?: true },
  resendDeferred = false,
): DeliveryOutcome {
  const { deliveryAttemptId, finalizationPending, manualReconciliationReference } = evidence;
  if (evidence.suppressed) return { status: 'suppressed' };
  if (evidence.queued || (resendDeferred && finalizationPending)) return { status: 'pending', deliveryAttemptId };
  if (evidence.success) {
    return {
      status: 'sent', deliveryAttemptId,
      ...(finalizationPending ? { finalizationPending } : {}),
      ...(manualReconciliationReference ? { manualReconciliationReference } : {}),
    };
  }
  if (!manualReconciliationReference && isDefinitivelyUnsent(evidence.metadata)) {
    return { status: 'failed', deliveryAttemptId };
  }
  return { status: 'uncertain', deliveryAttemptId, manualReconciliationReference: manualReconciliationReference ?? deliveryAttemptId };
}
