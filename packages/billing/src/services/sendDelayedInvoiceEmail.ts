import { createHash } from 'node:crypto';
import logger from '@alga-psa/core/logger';
import { algapayTables, createTenantKnex, runWithTenant } from '@alga-psa/db';
import { TenantEmailService, type BaseEmailParams, type DelayedEmailDispatch, type EmailSendResult, type PdfProviderResult } from '@alga-psa/email';
import {
  GeneratedPdfIntegrityError,
  isDefinitivelyUnsent,
  isInvoicePdfAttemptPending,
  releaseInvoicePdfAttempt,
} from './pdfGenerationService';
import { recordScheduledPdfOutcome, settlePdfDelivery } from './pdfDeliverySettlement';

/** The startup callback for delayed mail. Invoice settlement is scoped to the original queued send. */
export async function sendDelayedEmail(
  tenant: string,
  params: BaseEmailParams,
  dispatch?: DelayedEmailDispatch,
): Promise<void | 'accepted' | 'manual'> {
  if (dispatch?.settlement) {
    const identity = dispatch.settlement;
    if (identity.tenant !== tenant || (!dispatch.accepted && !dispatch.failureSettlementPending && !dispatch.unconfirmed)) {
      throw new GeneratedPdfIntegrityError();
    }
    if (dispatch.unconfirmed) {
      await recordScheduledPdfOutcome(identity, 'unconfirmed');
    } else {
      await settlePdfDelivery(identity, dispatch.accepted ?? 'failed', dispatch.immediate === true);
      await recordScheduledPdfOutcome(identity, dispatch.accepted ? 'accepted' :
        dispatch.failureReason === 'preflight' ? 'exhausted' : 'refused');
    }
    return;
  }
  const send = (beforeProviderDispatch?: () => Promise<boolean>, onProviderResult?: PdfProviderResult) =>
    TenantEmailService.getInstance(tenant).sendEmail({ ...params, tenantId: tenant }, beforeProviderDispatch, onProviderResult);
  const reservation = params.invoicePdfReservation;
  if (!reservation) {
    await send();
    return;
  }

  const { attemptId, localDelivery, ...identity } = reservation;
  if (identity.tenant !== tenant || params.entityType !== 'invoice' || identity.invoiceId !== params.entityId) {
    throw new GeneratedPdfIntegrityError();
  }
  if (dispatch?.accepted || dispatch?.failureSettlementPending) {
    await settlePdfDelivery(reservation, dispatch.accepted ?? 'failed', false);
    await recordScheduledPdfOutcome(reservation, dispatch.accepted ? 'accepted' :
      dispatch.failureReason === 'preflight' ? 'exhausted' : 'refused');
    return;
  }
  if (!await isInvoicePdfAttemptPending(identity, attemptId)) return;

  const release = () => releaseInvoicePdfAttempt(identity, attemptId);
  const buffer: unknown = params.attachments?.[0]?.content;

  return runWithTenant(tenant, async () => {
    const { knex } = await createTenantKnex();
    const record = localDelivery && await algapayTables(knex, tenant).deliveryRecords()
      .where({ send_reference: localDelivery.sendReference, owner: 'psa' }).first();
    const delegation = record && await algapayTables(knex, tenant).invoiceDelegations()
      .where({ delegation_id: record.delegation_id, invoice_id: identity.invoiceId }).first();
    if (localDelivery && (!record || record.acknowledged_at || !delegation)) {
      await release();
      return;
    }

    const invalidAttachment = params.attachments?.length !== 1 || !Buffer.isBuffer(buffer) ||
      params.attachments[0].contentType !== 'application/pdf' ||
      createHash('sha256').update(buffer).digest('hex') !== identity.sha256;
    if (dispatch?.preflightExhausted || invalidAttachment) {
      if (!dispatch || await dispatch.beginFailureSettlement(true)) {
        await settlePdfDelivery(reservation, 'failed', false);
        await recordScheduledPdfOutcome(reservation, 'exhausted');
      }
      return;
    }

    let receipt: import('@alga-psa/email').PdfDeliveryReceipt | undefined;
    let retained = false;
    const observe: PdfProviderResult = async (result, audit) => {
      if (result.success && !result.queued) {
        receipt ??= { providerMessageId: result.providerMessageId ?? result.messageId, audit };
        try {
          retained = !dispatch || await dispatch.beginAcceptedSettlement(receipt);
        } catch (error) {
          logger.error('Could not persist delayed PDF acceptance', { attemptId, error });
        }
      } else if (providerStarted && isDefinitivelyUnsent(result.metadata)) {
        retained = !dispatch || await dispatch.beginFailureSettlement();
      }
    };
    let providerStarted = false;
    let result: EmailSendResult;
    try {
      result = await send(dispatch && (async () => {
        providerStarted = await dispatch.beginDispatch();
        return providerStarted;
      }), observe);
    } catch (error) {
      const metadata = (error as { metadata?: Record<string, unknown> } | null)?.metadata;
      if (!isDefinitivelyUnsent(metadata)) {
        logger.warn('Delayed invoice email outcome is uncertain. Its PDF reservation remains active.', {
          tenant, invoiceId: identity.invoiceId, attemptId, error,
        });
        if (receipt) result = { success: true };
        else if (providerStarted || !dispatch) {
          await recordScheduledPdfOutcome(reservation, 'unconfirmed');
          return;
        } else {
          throw error;
        }
      } else {
        result = { success: false, metadata, error: error instanceof Error ? error.message : String(error) };
      }
    }
    if (result.queued) return;
    if (receipt || result.success) {
      if (!retained) await observe({ ...result, success: true });
      try {
        await settlePdfDelivery(reservation, receipt!, false);
      } catch (error) {
        if (retained) throw error;
        logger.error('Accepted delayed PDF requires manual reconciliation', { attemptId, error });
        await recordScheduledPdfOutcome(reservation, 'manual');
        return 'manual';
      }
      await recordScheduledPdfOutcome(reservation, 'accepted');
      return 'accepted';
    } else if (isDefinitivelyUnsent(result.metadata)) {
      if (result.metadata?.errorCode === 'DISPATCH_CLAIM_LOST') return;
      if (dispatch && !providerStarted && result.metadata?.retryable !== false) {
        throw new Error(result.error || 'Delayed invoice email preflight failed');
      }
      if (retained || !dispatch || await dispatch.beginFailureSettlement()) {
        await settlePdfDelivery(reservation, 'failed', false);
        await recordScheduledPdfOutcome(reservation, 'refused');
      }
    } else {
      await recordScheduledPdfOutcome(reservation, 'unconfirmed');
      logger.warn('Delayed invoice email outcome is uncertain. Its PDF reservation remains active.', {
        tenant, invoiceId: identity.invoiceId, attemptId,
      });
    }
  });
}
