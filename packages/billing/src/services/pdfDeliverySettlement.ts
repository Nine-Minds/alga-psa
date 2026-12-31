import logger from '@alga-psa/core/logger';
import { algapayTables, createTenantKnex, runWithTenant, tenantDb } from '@alga-psa/db';
import {
  DelayedEmailQueue, type EmailSendResult, type PdfDeliveryIdentity, type PdfDeliveryReceipt, type PdfProviderResult,
} from '@alga-psa/email';
import {
  GeneratedPdfIntegrityError, isDefinitivelyUnsent, publishPdfAttachment, releasePdfAttempt,
} from './pdfGenerationService';
import { recordInvoiceDeliverySettlement } from '@alga-psa/jobs/lib/invoiceEmailDeliveryProgress';
import { createKnexAlgaPaySyncStore } from './algapay/syncStore';
import { finalizeLocalInvoiceDeliveryOutcome, settleDelayedLocalInvoiceDelivery } from './algapay/invoiceDeliveryService';

export async function settlePdfDelivery(
  reservation: PdfDeliveryIdentity,
  outcome: 'failed' | PdfDeliveryReceipt,
  immediate: boolean,
): Promise<void> {
  const { attemptId, ...source } = reservation;
  const { tenant } = source;
  const identity = 'invoiceId' in reservation
    ? {
        tenant, invoiceId: reservation.invoiceId, documentId: source.documentId,
        generationKey: source.generationKey, fileId: source.fileId, sha256: source.sha256,
      }
    : source as Extract<PdfDeliveryIdentity, { salesOrderId: string }>;
  const localDelivery = 'invoiceId' in reservation ? reservation.localDelivery : undefined;
  if (outcome === 'failed' && (!localDelivery || immediate)) {
    await releasePdfAttempt(identity, attemptId);
    return;
  }

  await runWithTenant(tenant, async () => {
    const { knex } = await createTenantKnex();
    if (outcome !== 'failed' && outcome.audit) {
      await tenantDb(knex, tenant).table('email_sending_logs').insert({
        ...outcome.audit,
        tenant,
        pdf_delivery_attempt_id: attemptId,
        status: 'sent',
        entity_type: 'invoiceId' in identity ? 'invoice' : 'sales_order',
        entity_id: 'invoiceId' in identity ? identity.invoiceId : identity.salesOrderId,
      }).onConflict(knex.raw('(tenant, pdf_delivery_attempt_id) WHERE pdf_delivery_attempt_id IS NOT NULL')).ignore();
    }

    if (localDelivery && 'invoiceId' in identity) {
      const record = await algapayTables(knex, tenant).deliveryRecords()
        .where({ send_reference: localDelivery.sendReference, owner: 'psa' }).first();
      const delegation = record && await algapayTables(knex, tenant).invoiceDelegations()
        .where({ delegation_id: record.delegation_id, invoice_id: identity.invoiceId }).first();
      if ((!record || !delegation) && outcome !== 'failed') throw new GeneratedPdfIntegrityError();

      if (record && delegation && !record.acknowledged_at) {
        if (immediate && outcome !== 'failed') {
          await finalizeLocalInvoiceDeliveryOutcome({
            knex, tenant, invoiceId: identity.invoiceId, record, delegation,
            reportToAlgaPay: localDelivery.reportToAlgaPay,
            outcome: 'acknowledged', invoiceAttachment: identity, providerMessageId: outcome.providerMessageId,
          });
        } else {
          await settleDelayedLocalInvoiceDelivery(
            knex, identity, record, localDelivery.reportToAlgaPay,
            outcome === 'failed' ? 'failed' : 'sent',
            outcome === 'failed' ? undefined : outcome.providerMessageId,
          );
        }
      }
    }
    if (outcome === 'failed') await releasePdfAttempt(identity, attemptId);
    else await publishPdfAttachment(identity, attemptId);
  });
}

export type PreparedPdfSendResult = EmailSendResult & {
  finalizationPending?: true;
  manualReconciliationReference?: string;
  deliveryAttemptId?: string;
};

export async function recordScheduledPdfOutcome(
  identity: PdfDeliveryIdentity,
  outcome: 'accepted' | 'refused' | 'exhausted' | 'unconfirmed' | 'manual',
): Promise<void> {
  if (!('invoiceId' in identity) || !identity.job) return;
  const status = outcome === 'unconfirmed' ? 'uncertain'
    : outcome === 'exhausted' || outcome === 'refused' ? 'failed' : 'sent';
  await recordInvoiceDeliverySettlement(identity.tenant, identity.job.id, {
    invoiceId: identity.invoiceId,
    invoiceNumber: identity.job.invoiceNumber,
    deliveryAttemptId: identity.attemptId,
    status,
    ...(outcome === 'accepted' ? { guidance: 'deliveryRecorded' } :
      outcome === 'refused' ? { guidance: 'providerRefused' } :
      outcome === 'exhausted' ? { guidance: 'preflightExhausted' } :
      outcome === 'unconfirmed' ? { guidance: 'reconcileDelivery' } :
      { manualReconciliationReference: identity.attemptId }),
  });
}

function replayPdfOutcome(
  status: NonNullable<Awaited<ReturnType<DelayedEmailQueue['readPdfOperation']>>>['status'],
  attemptId?: string,
): PreparedPdfSendResult {
  const identity = attemptId ? { deliveryAttemptId: attemptId } : {};
  switch (status) {
    case 'accepted': return { success: true, ...identity };
    case 'finalizing': return { success: true, finalizationPending: true, ...identity };
    case 'manual': return { success: true, manualReconciliationReference: attemptId, ...identity };
    case 'failed': return {
      success: false, metadata: { definitelyNotSent: true },
      error: 'The previous attempt was refused and cleanup is pending.', ...identity,
    };
    default: return { success: false, queued: status === 'queued', ...identity };
  }
}

export async function readPreparedPdfDeliveryOutcome(tenant: string, operationId: string) {
  const operation = await DelayedEmailQueue.getInstance().readPdfOperation(tenant, operationId);
  return operation && replayPdfOutcome(operation.status, operation.attemptId);
}

/** Journal a terminal outcome before doing any work that depends on PostgreSQL. */
export async function sendPreparedPdfAttachment(
  reservation: PdfDeliveryIdentity,
  send: (onProviderResult: PdfProviderResult) => Promise<EmailSendResult>,
  operationId?: string,
  cleanupOnly = false,
): Promise<PreparedPdfSendResult> {
  const queue = DelayedEmailQueue.getInstance();
  const releaseUnsent = async () => {
    await releasePdfAttempt(reservation, reservation.attemptId).catch((error: unknown) => {
      logger.error('Could not release a PDF reservation before transport', { attemptId: reservation.attemptId, error });
    });
  };
  let claim: Awaited<ReturnType<typeof queue.beginImmediatePdfDelivery>>;
  try {
    claim = await queue.beginImmediatePdfDelivery(reservation, operationId, cleanupOnly);
  } catch (error) {
    await releaseUnsent();
    logger.error('PDF delivery journal unavailable before dispatch', { attemptId: reservation.attemptId, error });
    return { success: false, metadata: { definitelyNotSent: true }, error: 'The delivery queue is unavailable.' };
  }
  if (claim.existing) {
    // This execution never dispatched. Journal cleanup for its own reservation,
    // without touching the other execution's claim or pinned bytes.
    if (!cleanupOnly) {
      await sendPreparedPdfAttachment(
        reservation, async () => ({ success: false, metadata: { definitelyNotSent: true } }), undefined, true,
      );
    }
    return replayPdfOutcome(claim.existing === 'refusal-cleanup' ? 'failed' : claim.existing, claim.existingAttemptId);
  }

  let terminal: 'failed' | PdfDeliveryReceipt | undefined;
  let observed: EmailSendResult | undefined;
  let retained = false;
  const observe: PdfProviderResult = async (result, audit) => {
    if (!terminal) {
      if (result.queued) return;
      if (result.success) terminal = { providerMessageId: result.providerMessageId ?? result.messageId, audit };
      else if (isDefinitivelyUnsent(result.metadata)) terminal = 'failed';
      else return;
      observed = result;
    }
    if (!retained) {
      try {
        await claim.retain(terminal);
        retained = true;
      } catch (error) {
        logger.error('Could not persist PDF delivery outcome', { attemptId: reservation.attemptId, error });
      }
    }
  };

  const sendReference = 'invoiceId' in reservation ? reservation.localDelivery?.sendReference : undefined;
  const validateReference = async () => {
    if (cleanupOnly || !sendReference) return;
    // An intentional resend can win the connection lock before the previous
    // sender acquires its journal claim. Revalidate after acquiring that claim.
    await runWithTenant(reservation.tenant, async () => {
      const { knex } = await createTenantKnex();
      const record = await algapayTables(knex, reservation.tenant).deliveryRecords()
        .where({ send_reference: sendReference, owner: 'psa' }).first();
      if (!record) throw new GeneratedPdfIntegrityError();
      const store = createKnexAlgaPaySyncStore(knex);
      await store.connectionTransaction(reservation.tenant, record.connection_id, async (tx) => {
        if (!await tx.findDeliveryRecordBySendReference(reservation.tenant, record.connection_id, sendReference)) {
          throw new GeneratedPdfIntegrityError();
        }
      });
    });
  };

  let result: EmailSendResult;
  try {
    // Validation errors occur before the transport is invoked.
    result = await validateReference().then(
      () => send(observe),
      () => ({ success: false, metadata: { definitelyNotSent: true }, error: 'The local invoice delivery could not be verified.' }),
    );
  } catch (error) {
    result = {
      success: false, metadata: (error as { metadata?: Record<string, unknown> } | null)?.metadata,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  await observe(result);
  if (!terminal) {
    if (result.queued) await claim.finish('queued').catch((error: unknown) => {
      logger.error('Could not mark PDF dispatch as queued', { attemptId: reservation.attemptId, error });
    });
    return { ...result, deliveryAttemptId: reservation.attemptId };
  }
  try {
    await settlePdfDelivery(reservation, terminal, true);
  } catch (error) {
    if (retained) await claim.retry().catch((retryError: unknown) => {
      logger.warn('PDF delivery settlement lease will expire', { attemptId: reservation.attemptId, retryError });
    });
    logger.warn('PDF delivery settlement pending', { attemptId: reservation.attemptId, retained, error });
    if (terminal !== 'failed') {
      if (!retained) {
        await claim.finish('manual').catch((recordError: unknown) => {
          logger.error('Could not mark the accepted PDF delivery for manual reconciliation', {
            attemptId: reservation.attemptId, error: recordError,
          });
        });
      }
      return {
        ...observed!, deliveryAttemptId: reservation.attemptId,
        ...(retained ? { finalizationPending: true } : { manualReconciliationReference: reservation.attemptId }),
      };
    }
    return observed!;
  }
  await claim.finish(terminal === 'failed' ? 'failed' : 'accepted').catch((error: unknown) => {
    logger.warn('Could not close the PDF delivery journal', { attemptId: reservation.attemptId, retained, error });
  });
  return { ...observed!, deliveryAttemptId: reservation.attemptId };
}
