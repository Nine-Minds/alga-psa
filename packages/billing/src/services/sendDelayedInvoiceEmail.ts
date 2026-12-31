import { createHash } from 'node:crypto';
import logger from '@alga-psa/core/logger';
import { algapayTables, createTenantKnex, runWithTenant } from '@alga-psa/db';
import { TenantEmailService, type BaseEmailParams, type DelayedEmailDispatch, type EmailSendResult, type PdfProviderResult } from '@alga-psa/email';
import {
  GeneratedPdfIntegrityError,
  isDefinitivelyUnsent,
  isInvoicePdfAttemptPending,
} from './pdfGenerationService';
import { beginDelayedPdfAttempt, getPdfAttempt, retainPdfOutcome, terminalPdfAttempt } from './pdfDeliveryJournal';
import { recordScheduledPdfOutcome, settlePdfDelivery } from './pdfDeliverySettlement';

/** The startup callback for delayed mail. Invoice settlement is scoped to the original queued send. */
export async function sendDelayedEmail(
  tenant: string,
  params: BaseEmailParams,
  dispatch?: DelayedEmailDispatch,
): Promise<void | 'accepted' | 'manual'> {
  const queuedIdentity = dispatch?.settlement ?? params.invoicePdfReservation;
  if (queuedIdentity && queuedIdentity.tenant !== tenant) throw new GeneratedPdfIntegrityError();
  const attempt = queuedIdentity && await getPdfAttempt(tenant, queuedIdentity.attemptId);
  if (attempt && terminalPdfAttempt(attempt.state)) return attempt.state === 'accepted' ? 'accepted' : undefined;
  if (attempt?.state === 'accepting' || attempt?.state === 'refusing') {
    await settlePdfDelivery(attempt.reservation, attempt.receipt ?? 'failed', attempt.immediate,
      attempt.failure_reason === 'preflight');
    return attempt.state === 'accepting' ? 'accepted' : undefined;
  }
  if (dispatch?.settlement) {
    const identity = dispatch.settlement;
    if (!dispatch.accepted && !dispatch.failureSettlementPending && !dispatch.unconfirmed) {
      throw new GeneratedPdfIntegrityError();
    }
    if (dispatch.unconfirmed) {
      if (attempt?.state !== 'queued') await recordScheduledPdfOutcome(identity, 'unconfirmed');
    } else {
      await retainPdfOutcome(identity, dispatch.accepted ?? 'failed', dispatch.immediate === true,
        dispatch.failureReason === 'preflight');
      await settlePdfDelivery(identity, dispatch.accepted ?? 'failed', dispatch.immediate === true,
        dispatch.failureReason === 'preflight');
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
    await retainPdfOutcome(reservation, dispatch.accepted ?? 'failed', false, dispatch.failureReason === 'preflight');
    await settlePdfDelivery(reservation, dispatch.accepted ?? 'failed', false, dispatch.failureReason === 'preflight');
    await recordScheduledPdfOutcome(reservation, dispatch.accepted ? 'accepted' :
      dispatch.failureReason === 'preflight' ? 'exhausted' : 'refused');
    return;
  }
  if (!await isInvoicePdfAttemptPending(identity, attemptId)) return;
  if (!attempt) throw new Error('Queued PDF delivery has no journal attempt');

  const buffer: unknown = params.attachments?.[0]?.content;

  return runWithTenant(tenant, async () => {
    const { knex } = await createTenantKnex();
    const record = localDelivery && await algapayTables(knex, tenant).deliveryRecords()
      .where({ send_reference: localDelivery.sendReference, owner: 'psa' }).first();
    const delegation = record && await algapayTables(knex, tenant).invoiceDelegations()
      .where({ delegation_id: record.delegation_id, invoice_id: identity.invoiceId }).first();
    if (localDelivery && (!record || record.acknowledged_at || !delegation)) {
      await retainPdfOutcome(reservation, 'failed', false);
      await settlePdfDelivery(reservation, 'failed', false);
      return;
    }

    const invalidAttachment = params.attachments?.length !== 1 || !Buffer.isBuffer(buffer) ||
      params.attachments[0].contentType !== 'application/pdf' ||
      createHash('sha256').update(buffer).digest('hex') !== identity.sha256;
    if (dispatch?.preflightExhausted || invalidAttachment) {
      if (!dispatch || await dispatch.beginFailureSettlement(true)) {
        await retainPdfOutcome(reservation, 'failed', false, true);
        await settlePdfDelivery(reservation, 'failed', false, true);
        await recordScheduledPdfOutcome(reservation, 'exhausted');
      }
      return;
    }

    let terminal: 'failed' | import('@alga-psa/email').PdfDeliveryReceipt | undefined;
    let retained = false;
    let retainedInDb = false;
    const observe: PdfProviderResult = async (result, audit) => {
      if (!terminal) {
        if (result.success && !result.queued) {
          terminal = { providerMessageId: result.providerMessageId ?? result.messageId, audit };
        } else if (providerStarted && isDefinitivelyUnsent(result.metadata)) {
          terminal = 'failed';
        } else {
          return;
        }
      }
      try {
        retainedInDb ||= await retainPdfOutcome(reservation, terminal, false);
      } catch (error) {
        logger.warn('Could not persist delayed PDF result in PostgreSQL', { attemptId, error });
      }
      try {
        retained ||= !dispatch || (terminal === 'failed'
          ? await dispatch.beginFailureSettlement()
          : await dispatch.beginAcceptedSettlement(terminal));
      } catch (error) {
        logger.warn('Could not retain delayed PDF result in Redis', { attemptId, error });
      }
    };
    let providerStarted = false;
    let result: EmailSendResult;
    try {
      result = await send(async () => {
        providerStarted = await beginDelayedPdfAttempt(reservation,
          () => dispatch?.beginDispatch(true) ?? Promise.resolve(true));
        return providerStarted;
      }, observe);
    } catch (error) {
      const metadata = (error as { metadata?: Record<string, unknown> } | null)?.metadata;
      if (!isDefinitivelyUnsent(metadata)) {
        logger.warn('Delayed invoice email outcome is uncertain. Its PDF reservation remains active.', {
          tenant, invoiceId: identity.invoiceId, attemptId, error,
        });
        if (terminal && terminal !== 'failed') result = { success: true };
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
    if ((terminal && terminal !== 'failed') || result.success) {
      if (!terminal || (!retained && !retainedInDb)) await observe({ ...result, success: true });
      try {
        if (!terminal || terminal === 'failed') throw new GeneratedPdfIntegrityError();
        await settlePdfDelivery(reservation, terminal, false);
      } catch (error) {
        if (retained || retainedInDb) throw error;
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
      if (providerStarted) await observe(result);
      else if (dispatch) await dispatch.beginFailureSettlement();
      else await retainPdfOutcome(reservation, 'failed', false);
      await settlePdfDelivery(reservation, 'failed', false);
      await recordScheduledPdfOutcome(reservation, 'refused');
    } else {
      await recordScheduledPdfOutcome(reservation, 'unconfirmed');
      logger.warn('Delayed invoice email outcome is uncertain. Its PDF reservation remains active.', {
        tenant, invoiceId: identity.invoiceId, attemptId,
      });
    }
  });
}
