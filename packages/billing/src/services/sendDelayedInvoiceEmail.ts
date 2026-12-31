import { createHash } from 'node:crypto';
import logger from '@alga-psa/core/logger';
import { algapayTables, createTenantKnex, runWithTenant } from '@alga-psa/db';
import { TenantEmailService, type BaseEmailParams, type DelayedEmailDispatch, type EmailSendResult } from '@alga-psa/email';
import {
  GeneratedPdfIntegrityError,
  isDefinitivelyUnsent,
  isInvoicePdfAttemptPending,
  publishInvoicePdfAttachment,
  releaseInvoicePdfAttempt,
  sendPreparedPdfAttachment,
} from './pdfGenerationService';
import { settleDelayedLocalInvoiceDelivery } from './algapay/invoiceDeliveryService';

/** The startup callback for delayed mail. Invoice settlement is scoped to the original queued send. */
export async function sendDelayedEmail(
  tenant: string,
  params: BaseEmailParams,
  dispatch?: DelayedEmailDispatch,
): Promise<void> {
  const send = () => TenantEmailService.getInstance(tenant).sendEmail({ ...params, tenantId: tenant });
  const reservation = params.invoicePdfReservation;
  if (!reservation) {
    await send();
    return;
  }

  const { attemptId, localDelivery, ...identity } = reservation;
  if (identity.tenant !== tenant || params.entityType !== 'invoice' || identity.invoiceId !== params.entityId) {
    throw new GeneratedPdfIntegrityError();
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
      if (record && localDelivery) {
        await settleDelayedLocalInvoiceDelivery(knex, identity, record, localDelivery.reportToAlgaPay, 'failed');
      }
      await release();
      logger.error('Delayed invoice email failed before dispatch', {
        tenant, invoiceId: identity.invoiceId, attemptId,
        reason: invalidAttachment ? 'invalid attachment' : 'preflight retries exhausted',
      });
      return;
    }

    if (dispatch && !await dispatch.beginDispatch()) return;

    let result: EmailSendResult;
    try {
      result = await sendPreparedPdfAttachment({ identity, attemptId, buffer, release }, send);
    } catch (error) {
      const metadata = (error as { metadata?: Record<string, unknown> } | null)?.metadata;
      if (record && localDelivery && isDefinitivelyUnsent(metadata)) {
        await settleDelayedLocalInvoiceDelivery(knex, identity, record, localDelivery.reportToAlgaPay, 'failed');
      }
      throw error;
    }
    if (result.queued) return;
    if (result.success) {
      try {
        if (record && localDelivery) {
          await settleDelayedLocalInvoiceDelivery(knex, identity, record, localDelivery.reportToAlgaPay, 'sent',
            result.providerMessageId ?? result.messageId);
        }
      } finally {
        await publishInvoicePdfAttachment(identity, attemptId);
      }
    } else if (isDefinitivelyUnsent(result.metadata)) {
      if (record && localDelivery) {
        await settleDelayedLocalInvoiceDelivery(knex, identity, record, localDelivery.reportToAlgaPay, 'failed');
      }
    } else {
      logger.warn('Delayed invoice email outcome is uncertain. Its PDF reservation remains active.', {
        tenant, invoiceId: identity.invoiceId, attemptId,
      });
    }
  });
}
