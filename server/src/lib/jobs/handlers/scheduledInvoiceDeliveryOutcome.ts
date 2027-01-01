import { mapInvoiceDeliveryOutcome, readPreparedPdfDeliveryOutcome, readSettledInvoiceDeliveryAttempt } from '@alga-psa/billing/services';
import type { PreparedPdfSendResult } from '@alga-psa/billing/services';
import {
  isAlreadyAcknowledgedDeliveryRetry,
  isQueuedLocalInvoiceDelivery,
  type createKnexAlgaPaySyncStore,
} from '@alga-psa/billing/services/algapay';
import type { AlgapayDeliveryRecordRow } from '@alga-psa/db';
import type { InvoiceEmailDeliverySummary } from '@alga-psa/jobs';
import { isEstablishedInvoiceDelivery, mergeInvoiceDeliverySummary, summarizeInvoiceDelivery } from '@alga-psa/jobs/lib/invoiceEmailDeliveryProgress';

export type ScheduledDeliveryOutcome = {
  result: InvoiceEmailDeliverySummary['results'][number];
  replay?: PreparedPdfSendResult;
  record?: AlgapayDeliveryRecordRow;
  deferred?: boolean;
};

type ResendIntent = { isResend?: boolean; sendReference?: string };

export function classifyScheduledDelivery(input: {
  invoiceId: string;
  intent: ResendIntent;
  direct?: PreparedPdfSendResult;
  alias?: PreparedPdfSendResult;
  record?: AlgapayDeliveryRecordRow;
  previous?: InvoiceEmailDeliverySummary['results'][number];
  unavailable?: boolean;
  deferred?: boolean;
}): ScheduledDeliveryOutcome | undefined {
  const { invoiceId, intent, direct, alias, record, previous, unavailable } = input;
  const startsResend = Boolean(intent.isResend && intent.sendReference !== record?.send_reference);
  // A new resend can wait on an unsettled previous operation. A settled
  // previous operation cannot establish the result of the new resend.
  const aliasOutcome = alias && mapInvoiceDeliveryOutcome(alias, startsResend);
  const observesPrior = startsResend && Boolean(aliasOutcome &&
    (aliasOutcome.status === 'pending' || aliasOutcome.status === 'uncertain' ||
      aliasOutcome.manualReconciliationReference));
  const replay = direct ?? (!startsResend || observesPrior ? alias : undefined);
  const deferred = input.deferred ?? (direct ? Boolean(intent.isResend && direct.observesPriorAlgaPayAttempt) : observesPrior);
  const acknowledged = record && isAlreadyAcknowledgedDeliveryRetry(
    { record, created: false, resent: false }, intent,
  );
  const evidence = replay ?? (acknowledged ? { success: true } :
    record && isQueuedLocalInvoiceDelivery(record) ? { success: false, queued: true } :
    record?.owner === 'algapay' && record.remote_delivery_id && !startsResend
      ? { success: false, manualReconciliationReference: record.send_reference }
      : undefined);

  if (!evidence) {
    if (previous && isEstablishedInvoiceDelivery(previous)) {
      return { result: { ...previous, ...(unavailable ? { progressRecordingFailed: true } : {}) } };
    }
    // An inconclusive read cannot clear a dispatch fence.
    if (unavailable) return {
      result: { invoiceId, status: 'uncertain', evidenceUnavailable: true, progressRecordingFailed: true },
    };
    return undefined;
  }

  const result = {
    invoiceId,
    invoiceNumber: replay?.invoiceNumber ?? previous?.invoiceNumber,
    ...mapInvoiceDeliveryOutcome(evidence, deferred),
  };
  const merged = previous ? mergeInvoiceDeliverySummary(
    summarizeInvoiceDelivery([previous]), summarizeInvoiceDelivery([result]),
  ).results[0] : result;
  return { result: merged, replay, record: direct ? undefined : record, deferred };
}

export async function resolveScheduledDelivery(input: {
  tenant: string;
  invoiceId: string;
  jobOperationId: string;
  communicationKey: string;
  intent: ResendIntent;
  syncStore: Promise<ReturnType<typeof createKnexAlgaPaySyncStore>>;
  previous?: InvoiceEmailDeliverySummary['results'][number];
  previousUnavailable?: boolean;
}): Promise<ScheduledDeliveryOutcome | undefined> {
  const { tenant, invoiceId, jobOperationId, communicationKey, previous } = input;
  const [direct, communication] = await Promise.allSettled([
    readPreparedPdfDeliveryOutcome(tenant, jobOperationId, { invoiceId }),
    (async () => {
      const syncStore = await input.syncStore;
      const delegation = await syncStore.findDelegationByInvoiceId(tenant, invoiceId);
      return delegation ? await syncStore.findDeliveryRecordByCommunication(
        tenant, delegation.connection_id, delegation.delegation_id, communicationKey,
      ) : undefined;
    })(),
  ]);
  let replay = direct.status === 'fulfilled' ? direct.value : undefined;
  let settlementUnavailable = false;
  // The job recorded which attempt it was waiting on, even if registering
  // the observer failed. That attempt can settle or its communication can
  // move to a new send reference before this job replays.
  if (!replay && input.intent.isResend && previous?.deliveryAttemptId) {
    try {
      replay = await readSettledInvoiceDeliveryAttempt(tenant, invoiceId, previous.deliveryAttemptId);
    } catch {
      settlementUnavailable = true;
    }
  }
  const record = communication.status === 'fulfilled' ? communication.value ?? undefined : undefined;
  let alias: PreparedPdfSendResult | undefined;
  let aliasUnavailable = false;
  if (record?.owner === 'psa' && !replay) {
    try {
      alias = await readPreparedPdfDeliveryOutcome(tenant, `algapay:${record.send_reference}`, {
        invoiceId, sendReference: record.send_reference,
      });
    } catch {
      aliasUnavailable = true;
    }
  }
  return classifyScheduledDelivery({
    ...input,
    direct: replay,
    alias,
    record,
    unavailable: input.previousUnavailable || direct.status === 'rejected' || communication.status === 'rejected' || settlementUnavailable || aliasUnavailable,
  });
}
