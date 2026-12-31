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
import { settlePdfDelivery } from './pdfDeliverySettlement';

/** The startup callback for delayed mail. Invoice settlement is scoped to the original queued send. */
export async function sendDelayedEmail(
  tenant: string,
  params: BaseEmailParams,
  dispatch?: DelayedEmailDispatch,
): Promise<void> {
  if (dispatch?.settlement) {
    if (dispatch.settlement.tenant !== tenant || (!dispatch.accepted && !dispatch.failureSettlementPending)) {
      throw new GeneratedPdfIntegrityError();
    }
    await settlePdfDelivery(dispatch.settlement, dispatch.accepted ?? 'failed', dispatch.immediate === true);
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
    return;
  }
  if (!await isInvoicePdfAttemptPending(identity, attemptId)) return;

  const release = () => releaseInvoicePdfAttempt(identity, attemptId);
  const buffer: unknown = params.attachments?.[0]?.content;

  await runWithTenant(tenant, async () => {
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
      if (!dispatch || await dispatch.beginFailureSettlement()) {
        await settlePdfDelivery(reservation, 'failed', false);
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
        // An unknown transport error must not trigger the queue's preflight retry.
        return;
      }
      result = { success: false, metadata, error: error instanceof Error ? error.message : String(error) };
    }
    if (result.queued) return;
    if (receipt || result.success) {
      if (!retained) await observe({ ...result, success: true });
      if (retained) await settlePdfDelivery(reservation, receipt!, false);
    } else if (isDefinitivelyUnsent(result.metadata)) {
      if (result.metadata?.errorCode === 'DISPATCH_CLAIM_LOST') return;
      if (dispatch && !providerStarted && result.metadata?.retryable !== false) {
        throw new Error(result.error || 'Delayed invoice email preflight failed');
      }
      if (retained || !dispatch || await dispatch.beginFailureSettlement()) {
        await settlePdfDelivery(reservation, 'failed', false);
      }
    } else {
      logger.warn('Delayed invoice email outcome is uncertain. Its PDF reservation remains active.', {
        tenant, invoiceId: identity.invoiceId, attemptId,
      });
    }
  });
}
