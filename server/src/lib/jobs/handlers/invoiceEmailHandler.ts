import { createHash } from 'node:crypto';
import { summarizeInvoiceDelivery } from '@alga-psa/jobs/lib/invoiceEmailDeliveryProgress';
import type { InvoiceEmailDeliverySummary } from '@alga-psa/jobs';
import { JobService, JobStepResult } from 'server/src/services/job.service';
import { runAsJobActingUser } from './jobActingUser';
import { createPDFGenerationService, isDefinitivelyUnsent, prepareInvoicePdfAttachment, publishGeneratedDocumentsToClient, publishInvoicePdfAttachmentForRetry, observePreparedPdfDelivery, readPreparedPdfDeliveryOutcome, sendPreparedPdfAttachment, PendingPdfDeliveryError } from '@alga-psa/billing/services';
import { resolveInvoiceBillingRecipient } from '@alga-psa/billing/services';
import type { InvoiceCopyOptions } from '@alga-psa/billing/lib/invoiceEmailJobPayload';
import { buildInvoiceCc, resolveInvoiceCopyRecipients } from '@alga-psa/shared/billingClients/invoiceCopyRecipients';
import { StaticTemplateProcessor, TenantEmailService } from '@alga-psa/email';
import { getConnection } from 'server/src/lib/db/db';
import { tenantDb, type AlgapayDeliveryRecordRow } from '@alga-psa/db';
import { JobStatus } from 'server/src/types/job';
import { getInvoiceEmailLinkContext } from '@alga-psa/billing/actions/invoiceEmailLinkContext';
import { hasAlgaPayPendingPayment } from '@alga-psa/billing/services/algapay/hostedLinkResolver';
import { fetchTenantParty } from '@alga-psa/billing/lib/adapters/tenantPartyAdapter';
import {
  createKnexAlgaPaySyncStore,
  executeDelegatedInvoiceDelivery,
  finalizeLocalInvoiceDeliveryOutcome,
  isAlreadyAcknowledgedDeliveryRetry,
  isQueuedLocalInvoiceDelivery,
  prepareAlgaPayDeliveryRecord,
  resolveInvoiceDeliveryPlan,
  type AlgaPayDeliveryMode,
  type AlgaPayDeliveryRouteDecision,
  type ResolvedInvoiceDeliveryPlan,
} from '@alga-psa/billing/services/algapay';
import logger from '@alga-psa/core/logger';
import { formatCurrency } from '@alga-psa/core/lib/formatters';
import {
  getTenantDefaultLocale,
  resolveEmailLocale,
} from '@alga-psa/notifications/notifications/emailLocaleResolver';

/**
 * Gets the tenant company name for email templates.
 */
async function getTenantCompanyName(tenantId: string): Promise<string> {
  try {
    const knex = await getConnection();
    const party = await fetchTenantParty(knex, tenantId);
    return party?.name || 'Your Company';
  } catch {
    return 'Your Company';
  }
}

// Direct reads: this handler runs inside a background job with no request
// scope, so withAuth actions (which resolve the user from request headers)
// cannot be called here.

type JobInvoiceRow = Record<string, any> & {
  invoice_id: string;
  invoice_number: string | null;
  client_id: string;
  /** Which of the client's billing profiles this invoice bills, if segmented. */
  billing_profile_id?: string | null;
};

async function getInvoiceRow(tenantId: string, invoiceId: string): Promise<JobInvoiceRow | undefined> {
  const knex = await getConnection();
  const row = await tenantDb(knex, tenantId).table('invoices')
    .where({ invoice_id: invoiceId })
    .first<JobInvoiceRow | undefined>();
  if (row) {
    // The email template reads the view-model field name.
    row.currencyCode = row.currency_code;
  }
  return row;
}

async function getClientRow(
  tenantId: string,
  clientId: string
): Promise<{ client_name: string; location_address: string | null } | undefined> {
  const knex = await getConnection();
  const db = tenantDb(knex, tenantId);
  const query = db.table('clients as c').where('c.client_id', clientId);
  db.tenantJoin(query, 'client_locations as cl', 'c.client_id', 'cl.client_id', {
    type: 'left',
    on(join) {
      join.andOn('cl.is_default', '=', knex.raw('true'));
    },
  });
  return query.first('c.client_name', 'cl.address_line1 as location_address');
}

export interface InvoiceEmailJobData extends Record<string, unknown> {
  jobServiceId: string;
  tenantId: string;
  forwardedExecutionId?: string;
  invoiceIds: string[];
  senderId?: string;
  deliveryMode?: AlgaPayDeliveryMode;
  isResend?: boolean;
  copyOverrides?: InvoiceCopyOptions;
  /** False: only the main recipient. Absent (every older job too) means copies go out. */
  includeCopies?: boolean;
  steps: {
    stepName: string;
    type: string;
    metadata: {
      invoiceId?: string;
      tenantId: string;
    };
  }[];
  metadata: {
    user_id: string;
    tenantId: string;
  };
}

export class InvoiceEmailHandler {
  static async handle(pgBossJobId: string, data: InvoiceEmailJobData) {
    if (!data.jobServiceId) {
      throw new Error('jobServiceId is required in job data');
    }
    if (!data.tenantId) throw new Error('Tenant ID is required');

    // Background execution has no session; act as the user who enqueued the
    // job so the withAuth actions below (invoice rendering, client lookup)
    // resolve an identity and permissions.
    return runAsJobActingUser(
      {
        jobName: 'invoice_email',
        tenantId: data.tenantId,
        userId: (data as { user_id?: string }).user_id ?? data.metadata?.user_id,
      },
      () => InvoiceEmailHandler.execute(pgBossJobId, data)
    );
  }

  private static async execute(pgBossJobId: string, data: InvoiceEmailJobData) {
    const { tenantId, jobServiceId, invoiceIds, steps } = data;
    if (!invoiceIds || !invoiceIds.length) throw new Error('No invoice IDs provided');
    
    console.log(`Starting invoice email job: Processing ${invoiceIds.length} invoice(s) for tenant ${tenantId}`);

    const jobService = await JobService.create();
    // Use the factory function to create the PDF generation service
    const pdfService = createPDFGenerationService(tenantId);

    const results: InvoiceEmailDeliverySummary['results'] = [];
    let firstFailure: { error: unknown; message: string } | undefined;

    try {
      // Process each invoice
      for (let i = 0; i < invoiceIds.length; i++) {
        // Track job detail IDs for error handling for this invoice only
        let pdfDetailId: string | undefined;
        let emailDetailId: string | undefined;
        let pdfCompleted = false;
        let transportOutcome: InvoiceEmailDeliverySummary['results'][number] | undefined;
        let refusedAttemptId: string | undefined;
        const invoiceId = invoiceIds[i];
        const jobOperationId = `job:${pgBossJobId}:${invoiceId}`;
        const pdfStep = steps[i * 2]; // PDF generation step
        const emailStep = steps[i * 2 + 1]; // Email sending step

        try {
          // Get invoice details first for better logging
          const invoice = await getInvoiceRow(tenantId, invoiceId);
          if (!invoice || !invoice.invoice_number) {
            throw new Error(`Failed to get details for Invoice ID ${invoiceId}`);
          }

          const invoiceNumber = invoice.invoice_number;

          const observer = {
            id: jobServiceId, operationId: jobOperationId, invoiceNumber,
            pdfStep: pdfStep.stepName, emailStep: emailStep.stepName,
          };
          const recordReplay = async (id: string, deferred = false) => {
            let replay = await readPreparedPdfDeliveryOutcome(tenantId, id);
            if (!replay) return false;
            let progressRecordingFailed: true | undefined;
            if (replay.deliveryAttemptId) {
              try {
                replay = await observePreparedPdfDelivery(tenantId, replay.deliveryAttemptId, jobOperationId, observer) ?? replay;
              } catch (error) {
                if (!replay.success) throw error;
                progressRecordingFailed = true;
                logger.warn('[InvoiceEmailHandler] Could not reconcile replay progress', { tenantId, invoiceId, error });
              }
            }
            results.push({
              invoiceId, invoiceNumber,
              status: replay.queued || (deferred && replay.finalizationPending) ? 'pending'
                : replay.success ? 'sent' : isDefinitivelyUnsent(replay.metadata) ? 'failed' : 'uncertain',
              deliveryAttemptId: replay.deliveryAttemptId,
              finalizationPending: replay.finalizationPending,
              manualReconciliationReference: replay.manualReconciliationReference,
              progressRecordingFailed,
            });
            return true;
          };
          if (await recordReplay(jobOperationId)) continue;

          // Prepare single-owner local delivery record (if delegated) before sending.
          // A job can be queued without passing through the MSP send action, so
          // this is the last gate: a voided invoice is never emailed. Gates on
          // `cancelled` only; paid and autopay/replenishment sends are unchanged.
          if (String(invoice.status ?? '').toLowerCase() === 'cancelled') {
            throw new Error(`Invoice #${invoiceNumber} has been voided, so it cannot be emailed.`);
          }

          const client = await getClientRow(tenantId, invoice.client_id);
          if (!client) {
            throw new Error(`Client not found for Invoice #${invoiceNumber}`);
          }

          const knex = await getConnection(tenantId);

          // Pending ACH suppression: never send competing payment reminders while
          // an AlgaPay collection attempt is already processing settlement.
          if (await hasAlgaPayPendingPayment(knex, tenantId, invoiceId)) {
            logger.info('[InvoiceEmailHandler] Suppressing invoice email while AlgaPay payment is pending', {
              tenantId,
              invoiceId,
              invoiceNumber,
            });
            results.push({ invoiceId, invoiceNumber, status: 'suppressed' });
            continue;
          }

          // Resolve the billing recipient with the shared precedence used by
          // the direct MSP send action and Stripe customer creation.
          const resolved = await resolveInvoiceBillingRecipient({
            knexOrTrx: knex,
            tenantId,
            clientId: invoice.client_id,
            billingProfileId: invoice.billing_profile_id ?? null,
          });

          let recipientEmail = resolved.recipientEmail;
          let recipientName = resolved.recipientName || client.client_name;

          if (!recipientEmail) {
            throw new Error(`No valid email address found for ${client.client_name} (Invoice #${invoiceNumber})`);
          }

          // Resolve shared S8 delivery policy BEFORE PDF generation or dispatch.
          // When `alga-pay` is OFF (default) or the tenant has no AlgaPay connection/delegation,
          // `deliveryPlan.active` is false and today's send path executes unchanged.
          const deliveryPlan = await resolveInvoiceDeliveryPlan({
            knex,
            tenant: tenantId,
            userId: data.metadata?.user_id,
            invoice: {
              invoice_id: invoice.invoice_id,
              invoice_number: invoiceNumber,
              client_id: invoice.client_id,
              billing_profile_id: invoice.billing_profile_id ?? null,
              status: invoice.status,
              payment_method: invoice.payment_method ?? null,
              algapay_preferences: invoice.algapay_preferences,
            },
            senderId: data.senderId,
            options: {
              ...(data.deliveryMode ? { deliveryMode: data.deliveryMode } : {}),
              ...(data.isResend ? { isResend: true } : {}),
            },
          });

          let activeDeliveryPlan:
            | (Extract<ResolvedInvoiceDeliveryPlan, { active: true }> & {
                decision: Extract<AlgaPayDeliveryRouteDecision, { ok: true }>;
              })
            | null = null;
          if (deliveryPlan.active === true) {
            const decision = deliveryPlan.decision;
            if (decision.ok === false) {
              throw new Error(decision.message);
            }
            activeDeliveryPlan = { ...deliveryPlan, decision };
          }

          let localDeliveryDeferred = false;
          let localDeliveryAcknowledged = false;
          let localDeliveryRecord: AlgapayDeliveryRecordRow | null = null;
          if (
            activeDeliveryPlan &&
            activeDeliveryPlan.decision.owner === 'psa' &&
            activeDeliveryPlan.delegation
          ) {
            const syncStore = createKnexAlgaPaySyncStore(knex);
            const prepared = await prepareAlgaPayDeliveryRecord(syncStore, {
              tenant: tenantId,
              connectionId: activeDeliveryPlan.delegation.connection_id,
              delegationId: activeDeliveryPlan.delegation.delegation_id,
              communicationKind: activeDeliveryPlan.communicationKind,
              communicationKey: activeDeliveryPlan.communicationKey,
              owner: 'psa',
              isResend: data.isResend,
              ...(data.isResend ? {
                sendReference: 'send_job_' + createHash('sha256')
                  .update(JSON.stringify([tenantId, pgBossJobId, invoiceId, activeDeliveryPlan.communicationKey]))
                  .digest('hex'),
              } : {}),
            });
            localDeliveryRecord = prepared.record;
            localDeliveryDeferred = Boolean(prepared.resendDeferred || isQueuedLocalInvoiceDelivery(prepared.record));
            localDeliveryAcknowledged = isAlreadyAcknowledgedDeliveryRetry(prepared);
          }

          const operationId = localDeliveryRecord
            ? `algapay:${localDeliveryRecord.send_reference}`
            : jobOperationId;
          if (!localDeliveryAcknowledged && await recordReplay(operationId, localDeliveryDeferred)) continue;
          if (localDeliveryDeferred) {
            results.push({ invoiceId, invoiceNumber, status: 'pending' });
            continue;
          }

          // Create initial job detail records for both steps
          pdfDetailId = await jobService.createJobDetail(
            jobServiceId,
            pdfStep.stepName,
            'pending',
            {
              invoiceId,
              details: `Preparing to generate PDF for Invoice #${invoiceNumber} (${client.client_name})`
            }
          );

          emailDetailId = await jobService.createJobDetail(
            jobServiceId,
            emailStep.stepName,
            'pending',
            {
              invoiceId,
              recipientEmail,
              details: `Preparing to send Invoice #${invoiceNumber} to ${recipientName} (${recipientEmail}) at ${client.client_name}`
            }
          );

          // Start PDF generation
          const pdfProcessingDetails = {
            invoiceId,
            details: `Generating PDF for Invoice #${invoiceNumber} (${client.client_name})`
          };

          await jobService.updateJobDetailRecord(
            pdfDetailId!,
            'processing',
            pdfProcessingDetails
          );

          await jobService.updateJobStatus(jobServiceId, JobStatus.Processing, {
            tenantId,
            pgBossJobId,
            forwardedExecutionId: data.forwardedExecutionId,
            stepResult: {
              step: pdfStep.type,
              status: 'started',
              ...pdfProcessingDetails
            }
          });

          const fileInvoicePdf = async () => {
            // Generate PDF with invoice number
            const filedPdf = await pdfService.generateAndStore({
              forEmailDelivery: true,
              invoiceId,
              invoiceNumber,
              version: 1,
              userId: data.metadata?.user_id || 'system',
              renderAsService: !data.metadata?.user_id
            });

            const { file_id } = filedPdf;
            const pdfCompleteDetails = {
              invoiceId,
              file_id,
              details: `Generated PDF for Invoice #${invoiceNumber} (${client.client_name})`
            };

            // Update the existing job detail record for PDF generation
            await jobService.updateJobDetailRecord(
              pdfDetailId!,
              'completed',
              pdfCompleteDetails
            );

            pdfCompleted = true;

            await jobService.updateJobStatus(jobServiceId, JobStatus.Processing, {
              tenantId,
              pgBossJobId,
              forwardedExecutionId: data.forwardedExecutionId,
              stepResult: {
                step: pdfStep.type,
                status: 'completed',
                ...pdfCompleteDetails
              }
            });

            return filedPdf;
          };
          const startEmailStep = async () => {
            // Start email sending
            const emailProcessingDetails = {
              invoiceId,
              recipientEmail,
              details: `Sending Invoice #${invoiceNumber} to ${recipientName} (${recipientEmail}) at ${client.client_name}`
            };

            await jobService.updateJobDetailRecord(
              emailDetailId!,
              'processing',
              emailProcessingDetails
            );

            await jobService.updateJobStatus(jobServiceId, JobStatus.Processing, {
              tenantId,
              pgBossJobId,
              forwardedExecutionId: data.forwardedExecutionId,
              stepResult: {
                step: emailStep.type,
                status: 'started',
                ...emailProcessingDetails
              }
            });
          };
          const recordAwaitingDelivery = async (
            detailId: string,
            outcome: 'pending' | 'uncertain',
            record: AlgapayDeliveryRecordRow | null,
            deliveryAttemptId?: string,
          ) => {
            results.push({
              invoiceId, invoiceNumber, status: outcome,
              ...(deliveryAttemptId ? { deliveryAttemptId } : {}),
            });
            const details = {
              invoiceId,
              recipientEmail,
              deliveryOutcome: outcome,
              ...(record ? {
                deliveryOwner: 'psa',
                sendReference: record.send_reference,
                deliveryStatus: outcome === 'pending' ? 'delayed' : record.status,
              } : {}),
            };
            try {
              await jobService.updateJobDetailRecord(detailId, 'completed', details);
              await jobService.updateJobStatus(jobServiceId, JobStatus.Processing, {
                tenantId,
                pgBossJobId,
                forwardedExecutionId: data.forwardedExecutionId,
                stepResult: { step: emailStep.type, status: 'completed', ...details },
              });
            } catch (error) {
              logger.warn('[InvoiceEmailHandler] Could not persist the email step result', { tenantId, invoiceId, error });
            }
          };

          // Update invoice contact info
          invoice.contact = {
            name: recipientName,
            address: client.location_address || ''
          };

          // Resolve recipient locale consistently with interactive sends.
          const amountLocale = await resolveEmailLocale(tenantId, {
            email: recipientEmail,
            userType: 'client',
            clientId: invoice.client_id,
          }).catch(() => getTenantDefaultLocale(tenantId, 'client').catch(() => 'en'));

          // Authorized AlgaPay delegated delivery (`owner: 'algapay'`):
          // Never invoke TenantEmailService; dispatch through AlgaPay with ambiguous-timeout
          // GET recovery (zero duplicates, zero local fallback) and publish documents ONLY
          // after delegated acknowledgement.
          if (
            activeDeliveryPlan &&
            activeDeliveryPlan.decision.owner === 'algapay' &&
            activeDeliveryPlan.delegation
          ) {
            await fileInvoicePdf();
            await startEmailStep();
            const delegated = await executeDelegatedInvoiceDelivery({
              knex,
              tenant: tenantId,
              delegation: activeDeliveryPlan.delegation,
              communicationKind: activeDeliveryPlan.communicationKind,
              communicationKey: activeDeliveryPlan.communicationKey,
              recipientEmail,
              shareContactWithAlgaPay: activeDeliveryPlan.decision.shareContactWithAlgaPay,
              locale: amountLocale,
              isResend: data.isResend,
              ...(data.isResend ? {
                sendReference: 'send_job_' + createHash('sha256')
                  .update(JSON.stringify([tenantId, pgBossJobId, invoiceId, activeDeliveryPlan.communicationKey]))
                  .digest('hex'),
              } : {}),
            });

            transportOutcome = {
              invoiceId, invoiceNumber,
              status: delegated.acknowledged ? 'sent' : 'uncertain',
              ...(!delegated.acknowledged ? { guidance: 'reconcileDelivery' } : {}),
            };
            if (delegated.acknowledged) {
              await publishGeneratedDocumentsToClient(tenantId, 'invoice', invoiceId).catch((visibilityError) => {
                logger.warn('[InvoiceEmailHandler] Failed to publish invoice document to client', {
                  tenantId,
                  invoiceId,
                  error: visibilityError instanceof Error ? visibilityError.message : 'Unknown error',
                });
              });
            }

            const emailCompleteDetails = {
              invoiceId,
              deliveryOutcome: transportOutcome.status === 'sent' ? 'sent' as const : 'uncertain' as const,
              recipientEmail,
              deliveryOwner: 'algapay',
              sendReference: delegated.record.send_reference,
              deliveryStatus: delegated.record.status,
              details: delegated.acknowledged
                ? `Successfully dispatched Invoice #${invoiceNumber} via AlgaPay to ${recipientName} at ${client.client_name}`
                : `AlgaPay delivery for Invoice #${invoiceNumber} is unconfirmed`,
            };

            await jobService.updateJobDetailRecord(
              emailDetailId,
              'completed',
              emailCompleteDetails,
            );

            await jobService.updateJobStatus(jobServiceId, JobStatus.Processing, {
              tenantId,
              pgBossJobId,
              forwardedExecutionId: data.forwardedExecutionId,
              stepResult: {
                step: emailStep.type,
                status: 'completed',
                ...emailCompleteDetails,
              },
            });
            results.push(transportOutcome);
            continue;
          }

          // Copies go out only with an email we send ourselves: AlgaPay takes a single address.
          const cc = data.includeCopies === false ? [] : buildInvoiceCc(
            (await resolveInvoiceCopyRecipients({
              knexOrTrx: knex,
              tenantId,
              clientId: invoice.client_id,
              billingProfileId: invoice.billing_profile_id ?? null,
              toEmail: recipientEmail,
            })).copies,
            data.copyOverrides?.[invoiceId],
            recipientEmail,
          );

          // Idempotent retry of an already-acknowledged local send: skip duplicate email.
          if (localDeliveryRecord && localDeliveryAcknowledged) {
            transportOutcome = { invoiceId, invoiceNumber, status: 'sent' };
            await jobService.updateJobDetailRecord(pdfDetailId, 'completed', {
              invoiceId, details: `Using the previously acknowledged PDF for Invoice #${invoiceNumber}`,
            });
            const priorAttachment = localDeliveryRecord.invoice_attachment;
            const publicationError = await publishInvoicePdfAttachmentForRetry(tenantId, invoiceId, priorAttachment).catch((visibilityError) => {
              logger.warn('[InvoiceEmailHandler] Failed to publish invoice document to client', {
                tenantId,
                invoiceId,
                error: visibilityError instanceof Error ? visibilityError.message : 'Unknown error',
              });
              return 'The invoice email was sent, but its PDF could not be published.';
            });

            const emailCompleteDetails = {
              invoiceId,
              deliveryOutcome: 'sent' as const,
              recipientEmail,
              ...(publicationError ? { publicationError } : {}),
              deliveryOwner: 'psa',
              sendReference: localDeliveryRecord.send_reference,
              deliveryStatus: localDeliveryRecord.status,
              details: `Invoice #${invoiceNumber} was already sent to ${recipientName} at ${client.client_name}`,
            };

            await jobService.updateJobDetailRecord(
              emailDetailId,
              'completed',
              emailCompleteDetails,
            );

            await jobService.updateJobStatus(jobServiceId, JobStatus.Processing, {
              tenantId,
              pgBossJobId,
              forwardedExecutionId: data.forwardedExecutionId,
              stepResult: {
                step: emailStep.type,
                status: 'completed',
                ...emailCompleteDetails,
              },
            });
            results.push(transportOutcome);
            continue;
          }
          {
            // Build the shared invoice-email link context (payment + portal
            // URLs). Link failures never fail the email; the retained error is
            // logged and the email falls back to the portal CTA.
            const rawLinkContext = await getInvoiceEmailLinkContext(tenantId, {
              invoice_id: invoice.invoice_id,
              status: invoice.status,
              finalized_at: invoice.finalized_at,
              invoice_type: invoice.invoice_type,
              total_amount: invoice.total_amount,
              credit_applied: invoice.credit_applied,
              payment_method: invoice.payment_method ?? null,
            });
            const suppressPaymentLink = Boolean(activeDeliveryPlan?.decision.suppressPaymentLink);
            const linkContext = suppressPaymentLink
              ? { ...rawLinkContext, paymentUrl: undefined }
              : rawLinkContext;

            if (linkContext.paymentError) {
              logger.warn('[InvoiceEmailHandler] Failed to generate payment link', {
                tenantId,
                invoiceId,
                error: linkContext.paymentError,
              });
            }
            if (linkContext.paymentUrl) {
              logger.info('[InvoiceEmailHandler] Generated payment link', {
                tenantId,
                invoiceId,
              });
            }

            // Get tenant company name for email template
            const companyName = await getTenantCompanyName(tenantId);

            const currencyCode = invoice.currencyCode || 'USD';
            const amount = formatCurrency(
              ((invoice.total_amount || 0) - (invoice.credit_applied || 0)) / 100,
              amountLocale,
              currencyCode,
            );
            const subject = `Invoice ${invoiceNumber} from ${companyName}`;
            const html = `<p>Dear ${client.client_name},</p><p>Please find attached your invoice ${invoiceNumber} for ${amount}.</p>${linkContext.paymentUrl ? `<p><a href="${linkContext.paymentUrl}">Pay invoice</a></p>` : ''}${linkContext.portalUrl ? `<p><a href="${linkContext.portalUrl}">View invoice in the client portal</a></p>` : ''}<p>Thank you for your business!</p><p>Best regards,<br>${companyName}</p>`;
            const text = html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
            const emailService = TenantEmailService.getInstance(tenantId);
            const templateProcessor = new StaticTemplateProcessor(subject, html, text);
            const filedPdf = await fileInvoicePdf().catch(async (error: unknown) => {
              if (!(error instanceof PendingPdfDeliveryError) || !await recordReplay(operationId)) throw error;
            });
            if (!filedPdf || await recordReplay(operationId)) continue;
            await startEmailStep();
            const attachment = await prepareInvoicePdfAttachment(tenantId, invoiceId, filedPdf);
            const { identity, buffer } = attachment;
            const reservation = {
              ...identity,
              attemptId: attachment.attemptId,
              operationId,
              job: observer,
              ...(localDeliveryRecord && activeDeliveryPlan ? {
                localDelivery: {
                  sendReference: localDeliveryRecord.send_reference,
                  reportToAlgaPay: activeDeliveryPlan.decision.reportToAlgaPay,
                },
              } : {}),
            };
            const sendResult = await sendPreparedPdfAttachment(reservation, (observe) => emailService.sendEmail({
              tenantId,
              mailClass: 'billing',
              invoicePdfReservation: reservation,
              senderId: data.senderId,
              to: { email: recipientEmail, name: recipientName },
              ...(cc.length ? { cc } : {}),
              templateProcessor,
              attachments: [{ filename: `invoice_${invoiceNumber}.pdf`, content: buffer, contentType: 'application/pdf' }],
              entityType: 'invoice',
              entityId: invoiceId,
              userId: data.metadata?.user_id,
            }, undefined, observe), operationId);
            if (sendResult.deliveryAttemptId && sendResult.deliveryAttemptId !== attachment.attemptId) {
              const replay = await observePreparedPdfDelivery(tenantId, sendResult.deliveryAttemptId, jobOperationId, observer);
              if (replay) {
                results.push({
                  invoiceId, invoiceNumber, deliveryAttemptId: replay.deliveryAttemptId,
                  status: replay.queued ? 'pending' : replay.success ? 'sent'
                    : isDefinitivelyUnsent(replay.metadata) ? 'failed' : 'uncertain',
                  finalizationPending: replay.finalizationPending,
                  manualReconciliationReference: replay.manualReconciliationReference,
                });
                continue;
              }
            }
            if (!sendResult.success && !sendResult.queued && !isDefinitivelyUnsent(sendResult.metadata)) {
              logger.warn('[InvoiceEmailHandler] Invoice email delivery is uncertain', {
                tenantId, invoiceId, attemptId: attachment.attemptId,
              });
              transportOutcome = { invoiceId, invoiceNumber, status: 'uncertain' };
              await recordAwaitingDelivery(emailDetailId, 'uncertain', localDeliveryRecord, sendResult.deliveryAttemptId);
              if (sendResult.manualReconciliationReference) {
                results[results.length - 1].manualReconciliationReference = sendResult.manualReconciliationReference;
              }
              continue;
            }
            if (!sendResult.success || sendResult.queued) {
              const ownsReservation = !sendResult.deliveryAttemptId || sendResult.deliveryAttemptId === reservation.attemptId;
              if (ownsReservation && localDeliveryRecord && activeDeliveryPlan && activeDeliveryPlan.delegation) {
                await finalizeLocalInvoiceDeliveryOutcome({
                  knex,
                  tenant: tenantId,
                  invoiceId,
                  record: localDeliveryRecord,
                  delegation: activeDeliveryPlan.delegation,
                  reportToAlgaPay: activeDeliveryPlan.decision.reportToAlgaPay,
                  outcome: sendResult.queued ? 'delayed' : 'failed',
                  invoiceAttachment: sendResult.queued ? identity : undefined,
                  providerMessageId: sendResult.providerMessageId ?? sendResult.messageId ?? null,
                  locale: amountLocale,
                  reason: sendResult.queued ? 'local_rate_limited_queued' : sendResult.error,
                }).catch((recordErr) => {
                  logger.warn('[InvoiceEmailHandler] Failed to update AlgaPay local delivery record', {
                    tenantId,
                    invoiceId,
                    error: recordErr instanceof Error ? recordErr.message : String(recordErr),
                  });
                });
              }
              if (sendResult.queued) {
                transportOutcome = { invoiceId, invoiceNumber, status: 'pending' };
                await recordAwaitingDelivery(emailDetailId, 'pending', localDeliveryRecord, sendResult.deliveryAttemptId ?? attachment.attemptId);
                continue;
              }
              refusedAttemptId = sendResult.deliveryAttemptId;
              throw new Error(sendResult.error || 'Failed to send invoice email');
            }

            transportOutcome = {
              invoiceId, invoiceNumber, status: 'sent',
              deliveryAttemptId: sendResult.deliveryAttemptId,
              ...(sendResult.finalizationPending ? { finalizationPending: true } : {}),
              ...(sendResult.manualReconciliationReference ? {
                manualReconciliationReference: sendResult.manualReconciliationReference,
              } : {}),
            };
            const emailCompleteDetails = {
              invoiceId,
              deliveryOutcome: 'sent' as const,
              recipientEmail,
              ...(sendResult.finalizationPending ? { finalizationPending: true } : {}),
              ...(sendResult.manualReconciliationReference ? {
                manualReconciliationReference: sendResult.manualReconciliationReference,
              } : {}),
              ...(cc.length ? { ccEmails: cc.map((copy) => copy.email) } : {}),
              ...(localDeliveryRecord
                ? {
                    deliveryOwner: 'psa',
                    sendReference: localDeliveryRecord.send_reference,
                    deliveryStatus: sendResult.finalizationPending || sendResult.manualReconciliationReference ? localDeliveryRecord.status : 'sent',
                  }
                : {}),
              details: `Successfully sent Invoice #${invoiceNumber} to ${recipientName} at ${client.client_name}`,
            };

            // Update the existing job detail record for email sending
            await jobService.updateJobDetailRecord(
              emailDetailId,
              'completed',
              emailCompleteDetails
            );

            await jobService.updateJobStatus(jobServiceId, JobStatus.Processing, {
              tenantId,
              pgBossJobId,
              forwardedExecutionId: data.forwardedExecutionId,
              stepResult: {
                step: emailStep.type,
                status: 'completed',
                ...emailCompleteDetails
              }
            });

            results.push(transportOutcome);
          }

        } catch (error) {
          if (transportOutcome) {
            results.push(transportOutcome);
            transportOutcome.progressRecordingFailed = true;
            logger.warn('[InvoiceEmailHandler] Failed to record job progress after dispatch', { tenantId, invoiceId, error });
            continue;
          }
          console.log('failed to process invoice:', error);
          const invoice = await getInvoiceRow(tenantId, invoiceId).catch(() => undefined);
          const client = invoice ? await getClientRow(tenantId, invoice.client_id).catch(() => undefined) : undefined;
          const invoiceNumber = invoice?.invoice_number || 'unknown';
          const clientName = client?.client_name || 'Unknown Client';

          const errorMessage = error instanceof Error ? error.message : 'Unknown error';
          const contextualError = `Failed to process Invoice #${invoiceNumber} for ${clientName}: ${errorMessage}`;
          
          // Record the failure in job_details
          // Update existing job detail records to failed status
          if (pdfDetailId && !pdfCompleted) {
            await jobService.updateJobDetailRecord(
              pdfDetailId,
              'failed',
              {
                error: contextualError,
                invoiceId,
                invoiceNumber,
                clientName
              }
            );
          }
          if (emailDetailId) {
            await jobService.updateJobDetailRecord(
              emailDetailId,
              'failed',
              {
                error: contextualError,
                invoiceId,
                invoiceNumber,
                clientName
              }
            );
          }

          results.push({
            invoiceId, status: 'failed', invoiceNumber: invoice?.invoice_number ?? undefined, error: contextualError,
            ...(error instanceof PendingPdfDeliveryError ? { guidance: 'previousDeliveryPending' } : {}),
            ...(refusedAttemptId ? { deliveryAttemptId: refusedAttemptId, guidance: 'providerRefused' } : {}),
          });
          firstFailure ??= { error, message: contextualError };
        }
      }
    } catch (error: unknown) {
      await jobService.updateJobStatus(jobServiceId, JobStatus.Failed, {
        error: error instanceof Error ? error.message : 'Unknown error',
        tenantId,
        pgBossJobId,
        forwardedExecutionId: data.forwardedExecutionId,
      });
      throw error;
    }

    const deliverySummary = summarizeInvoiceDelivery(results);
    // Retrying a partially processed batch could resend acknowledged or queued mail.
    const allFailed = deliverySummary.failureCount === invoiceIds.length;
    const writeSummary = () => jobService.updateJobStatus(jobServiceId, allFailed ? JobStatus.Failed : JobStatus.Completed, {
      tenantId,
      pgBossJobId,
      forwardedExecutionId: data.forwardedExecutionId,
      deliverySummary,
      ...(allFailed ? { error: firstFailure?.message } : {}),
    });
    try {
      await writeSummary();
    } catch (error) {
      if (allFailed) throw error;
      logger.warn('[InvoiceEmailHandler] Could not persist the delivery summary', { tenantId, jobServiceId, error });
      for (const outcome of results) {
        if (outcome.status === 'sent') outcome.progressRecordingFailed = true;
      }
      await writeSummary().catch((retryError: unknown) => {
        logger.error('[InvoiceEmailHandler] Delivery summary recording failed again', { tenantId, jobServiceId, error: retryError });
      });
    }
    if (allFailed && firstFailure) throw firstFailure.error;
    return deliverySummary;
  }
}
