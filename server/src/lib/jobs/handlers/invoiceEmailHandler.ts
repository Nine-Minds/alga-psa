import { isInvoicePaidReceipt, type InvoiceEmailCommunicationKind } from '@alga-psa/billing/lib/invoiceEmailJobPayload';
import { JobService, JobStepResult } from 'server/src/services/job.service';
import { runAsJobActingUser } from './jobActingUser';
import { PDFGenerationService, createPDFGenerationService, publishGeneratedDocumentsToClient } from '@alga-psa/billing/services';
import { resolveInvoiceBillingRecipient } from '@alga-psa/billing/services';
import type { InvoiceCopyOptions } from '@alga-psa/billing/lib/invoiceEmailJobPayload';
import { buildInvoiceCc, resolveInvoiceCopyRecipients } from '@alga-psa/shared/billingClients/invoiceCopyRecipients';
import { StaticTemplateProcessor, TenantEmailService } from '@alga-psa/email';
import { StorageService } from '@alga-psa/storage/StorageService';
import { getConnection } from 'server/src/lib/db/db';
import { tenantDb, withTransaction, type AlgapayDeliveryRecordRow } from '@alga-psa/db';
import { JobStatus } from 'server/src/types/job';
import { getInvoiceEmailLinkContext } from '@alga-psa/billing/actions/invoiceEmailLinkContext';
import {
  getAlgaPayInvoiceEmailCollection,
  hasAlgaPayPendingPayment,
  hasAlgaPayRepaymentHold,
} from '@alga-psa/billing/services/algapay/hostedLinkResolver';
import { fetchTenantParty } from '@alga-psa/billing/lib/adapters/tenantPartyAdapter';
import {
  createKnexAlgaPaySyncStore,
  executeDelegatedInvoiceDelivery,
  finalizeLocalInvoiceDeliveryOutcome,
  isAlgaPayFlagEnabled,
  isAlreadyAcknowledgedDeliveryRetry,
  prepareAlgaPayDeliveryRecord,
  resolveInitialInvoiceEmailBalance,
  resolveInvoiceDeliveryPlan,
  type AlgaPayDeliveryMode,
  type AlgaPayDeliveryRouteDecision,
  type ResolvedInvoiceDeliveryPlan,
} from '@alga-psa/billing/services/algapay';
import logger from '@alga-psa/core/logger';
import { formatCurrency, formatCurrencyFromMinorUnits } from '@alga-psa/core/lib/formatters';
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
  communicationKind?: InvoiceEmailCommunicationKind;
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

    const completedInvoices = new Set<string>();
    const retryEmailDetails = new Map<string, {
      id: string;
      delay?: { deliveryDelayReason: string; deliveryDelayMessage: string };
    }>();
    const delays: string[] = [];

    try {
      const knex = await getConnection(tenantId);
      const job = (connection = knex) => tenantDb(connection, tenantId).table('jobs').where({ job_id: jobServiceId });
      const record = await job().first<{ metadata: { initialCreditDeliveryHold?: boolean } | null }>('metadata');
      let hasCreditHoldCheckpoint = record?.metadata?.initialCreditDeliveryHold === true;

      if (hasCreditHoldCheckpoint) {
        // Only a batch that encountered an accepted hold resumes from prior
        // successes. The job marker survives both credit recovery and flag rollback.
        const emailSteps = new Map(invoiceIds.map((id, index) => [id, steps[index * 2 + 1]?.stepName]));
        for (const detail of await jobService.getJobDetails(jobServiceId, knex, tenantId)) {
          const invoiceId = detail.metadata?.invoiceId;
          if (typeof invoiceId !== 'string' || emailSteps.get(invoiceId) !== detail.stepName) continue;
          if (detail.status === 'completed') completedInvoices.add(invoiceId);
          const { deliveryDelayReason, deliveryDelayMessage } = detail.metadata ?? {};
          if (detail.status !== 'completed') {
            const delay = typeof deliveryDelayReason === 'string' && typeof deliveryDelayMessage === 'string'
              ? { deliveryDelayReason, deliveryDelayMessage }
              : undefined;
            retryEmailDetails.set(invoiceId, { id: detail.id, delay });
          }
        }
      }

      // Process each invoice
      for (let i = 0; i < invoiceIds.length; i++) {
        // Track job detail IDs for error handling for this invoice only
        let pdfDetailId: string | undefined;
        const invoiceId = invoiceIds[i];
        if (completedInvoices.has(invoiceId)) continue;
        const retryDetail = retryEmailDetails.get(invoiceId);
        let emailDetailId = retryDetail?.id;
        let delayMetadata = retryDetail?.delay;

        const pdfStep = steps[i * 2]; // PDF generation step
        const emailStep = steps[i * 2 + 1]; // Email sending step

        try {
          // Get invoice details first for better logging
          const invoice = await getInvoiceRow(tenantId, invoiceId);
          if (!invoice || !invoice.invoice_number) {
            throw new Error(`Failed to get details for Invoice ID ${invoiceId}`);
          }
          // Every client-facing send must wait for Xero's number (alga-2026-0002746).
          // The send actions refuse earlier; this covers jobs enqueued by other
          // producers (prepaid auto-issue) and invoices refinalized after scheduling.
          if (invoice.invoice_number_source === 'pending_external') {
            throw new Error(
              `Invoice ${invoice.invoice_number} is waiting for its invoice number from Xero. Export it to Xero, or wait for the next sync, before sending it.`
            );
          }

          // A job can be queued without passing through the MSP send action, so
          // this is the last gate: a voided invoice is never emailed. Gates on
          // `cancelled` only; paid and autopay/replenishment sends are unchanged.
          if (String(invoice.status ?? '').toLowerCase() === 'cancelled') {
            throw new Error(`Invoice #${invoice.invoice_number} has been voided, so it cannot be emailed.`);
          }

          const client = await getClientRow(tenantId, invoice.client_id);
          if (!client) {
            throw new Error(`Client not found for Invoice #${invoice.invoice_number}`);
          }

          const delayDelivery = async (
            hold: Extract<Awaited<ReturnType<typeof resolveInitialInvoiceEmailBalance>>, { held: true }>,
          ) => {
            if (!hasCreditHoldCheckpoint) {
              await withTransaction(knex, async (trx) => {
                const current = await job(trx).forUpdate().first('metadata');
                if (!current) throw new Error(`Job with ID ${jobServiceId} not found`);
                await job(trx).update({
                  metadata: JSON.stringify({ ...current.metadata, initialCreditDeliveryHold: true }),
                });
              });
              hasCreditHoldCheckpoint = true;
            }
            const details = `Delivery for Invoice #${invoice.invoice_number} is delayed. ${hold.message}`;
            const metadata = {
              invoiceId, invoiceNumber: invoice.invoice_number, details,
              deliveryDelayReason: hold.reason, deliveryDelayMessage: details,
            };
            if (emailDetailId) {
              await jobService.updateJobDetailRecord(emailDetailId, 'pending', metadata);
            } else {
              await jobService.createJobDetail(jobServiceId, emailStep.stepName, 'pending', metadata);
            }
            delays.push(details);
          };

          const initialBalance = await resolveInitialInvoiceEmailBalance(knex, tenantId, invoiceId);
          if (initialBalance.held === true && initialBalance.reason === 'algapay-credit-resolution-pending') {
            await delayDelivery(initialBalance);
            continue;
          }

          // Credit has resolved. Record bank-payment suppression on the same
          // step before skipping transport, or clear the hold before delivery.
          delayMetadata = undefined;
          if (data.communicationKind !== 'receipt' && await hasAlgaPayPendingPayment(knex, tenantId, invoiceId)) {
            if (emailDetailId) {
              await jobService.updateJobDetailRecord(emailDetailId, 'completed', {
                invoiceId,
                invoiceNumber: invoice.invoice_number,
                details: `Email for Invoice #${invoice.invoice_number} was skipped because a bank payment is pending.`,
                deliveryStatus: 'suppressed',
                deliverySuppressionReason: 'bank-payment-pending',
              });
            }
            continue;
          }
          if (initialBalance.held === true) {
            await delayDelivery(initialBalance);
            continue;
          }
          if (emailDetailId && retryDetail?.delay) {
            await jobService.updateJobDetailRecord(emailDetailId, 'pending', { invoiceId, invoiceNumber: invoice.invoice_number });
          }
          const legacyPaidReceipt =
            (data.communicationKind === 'receipt' || data.communicationKind === 'reminder') &&
            isInvoicePaidReceipt(invoice.status, data.communicationKind);
          if (data.communicationKind === 'receipt' && !legacyPaidReceipt) {
            throw new Error('A receipt requires a settled invoice.');
          }
          const algaPayEnabled = await isAlgaPayFlagEnabled({
            tenantId,
            userId: data.metadata?.user_id,
          });
          const readCollection = async () => {
            if (!algaPayEnabled) {
              const held = data.communicationKind !== 'receipt' && await hasAlgaPayRepaymentHold(knex, tenantId, invoiceId);
              return {
                balanceDue: null, isPaidReceipt: legacyPaidReceipt,
                reason: held ? 'reconciliation_required' as const : null,
                delegation: undefined, suppressPaymentLink: held,
              };
            }
            return getAlgaPayInvoiceEmailCollection(knex, tenantId, invoiceId, data.communicationKind);
          };
          const initialCollection = await readCollection();
          if (initialCollection.reason) {
            logger.info('[InvoiceEmailHandler] Invoice email suppressed', {
              invoiceId,
              reason: initialCollection.reason,
            });
            continue;
          }

          const { isPaidReceipt } = initialCollection;
          const verifyDelivery = async () => {
            const collection = await readCollection();
            if (collection.isPaidReceipt !== isPaidReceipt) {
              throw new Error('Invoice collection changed while preparing the email.');
            }
            return collection;
          };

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
            throw new Error(`No valid email address found for ${client.client_name} (Invoice #${invoice.invoice_number})`);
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
              invoice_number: invoice.invoice_number,
              client_id: invoice.client_id,
              billing_profile_id: invoice.billing_profile_id ?? null,
              status: invoice.status,
              payment_method: invoice.payment_method ?? null,
              algapay_preferences: invoice.algapay_preferences,
            },
            senderId: data.senderId,
            options: {
              deliveryMode: isPaidReceipt || initialCollection.suppressPaymentLink ? 'nonpayment' : data.deliveryMode,
              communicationKind: isPaidReceipt ? 'receipt' : data.communicationKind,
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

          // Create initial job detail records for both steps
          pdfDetailId = await jobService.createJobDetail(
            jobServiceId,
            pdfStep.stepName,
            'pending',
            {
              invoiceId,
              details: `Preparing to generate PDF for Invoice #${invoice.invoice_number} (${client.client_name})`
            }
          );

          emailDetailId ??= await jobService.createJobDetail(
            jobServiceId,
            emailStep.stepName,
            'pending',
            {
              invoiceId,
              recipientEmail,
              details: `Preparing to send Invoice #${invoice.invoice_number} to ${recipientName} (${recipientEmail}) at ${client.client_name}`
            }
          );

          // Start PDF generation
          const pdfProcessingDetails = {
            invoiceId,
            details: `Generating PDF for Invoice #${invoice.invoice_number} (${client.client_name})`
          };

          await jobService.updateJobDetailRecord(
            pdfDetailId,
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

          // Generate PDF with invoice number
          const { file_id } = await pdfService.generateAndStore({
            invoiceId,
            invoiceNumber: invoice.invoice_number,
            version: 1,
            userId: data.metadata?.user_id || 'system'
          });

          const pdfCompleteDetails = {
            invoiceId,
            file_id,
            details: `Generated PDF for Invoice #${invoice.invoice_number} (${client.client_name})`
          };

          // Update the existing job detail record for PDF generation
          await jobService.updateJobDetailRecord(
            pdfDetailId,
            'completed',
            pdfCompleteDetails
          );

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

          // Start email sending
          const emailProcessingDetails = {
            invoiceId,
            recipientEmail,
            details: `Sending Invoice #${invoice.invoice_number} to ${recipientName} (${recipientEmail}) at ${client.client_name}`
          };

          await jobService.updateJobDetailRecord(
            emailDetailId,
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
              verifyCollection: async () => {
                const collection = await verifyDelivery();
                if (collection.reason || collection.suppressPaymentLink || collection.delegation?.revision !== activeDeliveryPlan.delegation?.revision) {
                  throw new Error('Invoice payment request changed. Refresh the invoice before retrying.');
                }
              },
            });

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
              recipientEmail,
              deliveryOwner: 'algapay',
              sendReference: delegated.record.send_reference,
              deliveryStatus: delegated.record.status,
              details: `Successfully dispatched Invoice #${invoice.invoice_number} via AlgaPay to ${recipientName} at ${client.client_name}`,
            };

            await jobService.updateJobDetailRecord(
              emailDetailId,
              'completed',
              emailCompleteDetails,
            );
            emailDetailId = undefined;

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

          // Prepare single-owner local delivery record (if delegated) before sending.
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
            });
            localDeliveryRecord = prepared.record;

            // Idempotent retry of an already-acknowledged local send: skip duplicate email.
            if (isAlreadyAcknowledgedDeliveryRetry(prepared)) {
              await publishGeneratedDocumentsToClient(tenantId, 'invoice', invoiceId).catch((visibilityError) => {
                logger.warn('[InvoiceEmailHandler] Failed to publish invoice document to client', {
                  tenantId,
                  invoiceId,
                  error: visibilityError instanceof Error ? visibilityError.message : 'Unknown error',
                });
              });

              const emailCompleteDetails = {
                invoiceId,
                recipientEmail,
                deliveryOwner: 'psa',
                sendReference: prepared.record.send_reference,
                deliveryStatus: prepared.record.status,
                details: `Invoice #${invoice.invoice_number} was already sent to ${recipientName} at ${client.client_name}`,
              };

              await jobService.updateJobDetailRecord(
                emailDetailId,
                'completed',
                emailCompleteDetails,
              );
              emailDetailId = undefined;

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
              continue;
            }
          }

          // Get the PDF content and send email
          const { buffer } = await StorageService.downloadFile(file_id);
          {
            // Build the shared invoice-email link context (payment + portal
            // URLs). Link failures never fail the email; the retained error is
            // logged and the email falls back to the portal CTA.
            const rawLinkContext = await getInvoiceEmailLinkContext(tenantId, {
              invoice_id: invoice.invoice_id,
              status: initialBalance.paidReceiptAmountMinor === undefined ? invoice.status : 'paid',
              finalized_at: invoice.finalized_at,
              invoice_type: invoice.invoice_type,
              total_amount: invoice.total_amount,
              credit_applied: invoice.credit_applied,
              payment_method: invoice.payment_method ?? null,
            });
            if (rawLinkContext.deliveryHold) {
              await delayDelivery(rawLinkContext.deliveryHold);
              continue;
            }
            const suppressPaymentLink = isPaidReceipt || Boolean(activeDeliveryPlan?.decision.suppressPaymentLink);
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

            const collection = await verifyDelivery();
            if (collection.reason) throw new Error(`Invoice collection blocked: ${collection.reason}`);
            if (collection.suppressPaymentLink ||
                (collection.delegation && !linkContext.durablePaymentLink && linkContext.paymentUrl !== collection.delegation.hosted_url)) {
              linkContext.paymentUrl = undefined;
            }
            const currencyCode = invoice.currencyCode || 'USD';
            const resolvedEmailAmount = rawLinkContext.paidReceiptAmountMinor ?? rawLinkContext.verifiedBalanceDueMinor
              ?? initialBalance.paidReceiptAmountMinor ?? initialBalance.balanceDueMinor ?? collection.balanceDue ?? undefined;
            const amount = resolvedEmailAmount === undefined
              ? formatCurrency(((invoice.total_amount || 0) - (invoice.credit_applied || 0)) / 100, amountLocale, currencyCode)
              : formatCurrencyFromMinorUnits(resolvedEmailAmount, amountLocale, currencyCode);
            const subject = `${isPaidReceipt ? 'Receipt for invoice' : 'Invoice'} ${invoice.invoice_number} from ${companyName}`;
            const html = `<p>Dear ${client.client_name},</p><p>${isPaidReceipt ? `Invoice ${invoice.invoice_number} is settled.` : `Please find attached your invoice ${invoice.invoice_number} for ${amount}.`}</p>${linkContext.paymentUrl ? `<p><a href="${linkContext.paymentUrl}">Pay invoice</a></p>` : ''}${linkContext.portalUrl ? `<p><a href="${linkContext.portalUrl}">View invoice in the client portal</a></p>` : ''}<p>Thank you for your business!</p><p>Best regards,<br>${companyName}</p>`;
            const text = html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
            const sendResult = await TenantEmailService.getInstance(tenantId).sendEmail({
              tenantId,
              mailClass: 'billing',
              senderId: data.senderId,
              to: { email: recipientEmail, name: recipientName },
              ...(cc.length ? { cc } : {}),
              templateProcessor: new StaticTemplateProcessor(subject, html, text),
              attachments: [{ filename: `invoice_${invoice.invoice_number}.pdf`, content: buffer, contentType: 'application/pdf' }],
              entityType: 'invoice',
              entityId: invoiceId,
              userId: data.metadata?.user_id,
            });
            if (!sendResult.success || sendResult.queued) {
              if (localDeliveryRecord && activeDeliveryPlan && activeDeliveryPlan.delegation) {
                await finalizeLocalInvoiceDeliveryOutcome({
                  knex,
                  tenant: tenantId,
                  invoiceId,
                  record: localDeliveryRecord,
                  delegation: activeDeliveryPlan.delegation,
                  reportToAlgaPay: activeDeliveryPlan.decision.reportToAlgaPay,
                  outcome: sendResult.queued ? 'delayed' : 'failed',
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
              throw new Error(sendResult.error || 'Failed to send invoice email');
            }

            if (localDeliveryRecord && activeDeliveryPlan && activeDeliveryPlan.delegation) {
              const finalizedDelivery = await finalizeLocalInvoiceDeliveryOutcome({
                knex,
                tenant: tenantId,
                invoiceId,
                record: localDeliveryRecord,
                delegation: activeDeliveryPlan.delegation,
                reportToAlgaPay: activeDeliveryPlan.decision.reportToAlgaPay,
                outcome: 'acknowledged',
                providerMessageId: sendResult.providerMessageId ?? sendResult.messageId ?? null,
                locale: amountLocale,
              });
              localDeliveryRecord = finalizedDelivery.record;
            }

            // The invoice has reached the client, so the filed document may now
            // be shown in the client portal.
            await publishGeneratedDocumentsToClient(tenantId, 'invoice', invoiceId).catch((visibilityError) => {
              logger.warn('[InvoiceEmailHandler] Failed to publish invoice document to client', {
                tenantId,
                invoiceId,
                error: visibilityError instanceof Error ? visibilityError.message : 'Unknown error',
              });
            });

            const emailCompleteDetails = {
              invoiceId,
              recipientEmail,
              ...(cc.length ? { ccEmails: cc.map((copy) => copy.email) } : {}),
              ...(localDeliveryRecord
                ? {
                    deliveryOwner: 'psa',
                    sendReference: localDeliveryRecord.send_reference,
                    deliveryStatus: localDeliveryRecord.status,
                  }
                : {}),
              details: `Successfully sent Invoice #${invoice.invoice_number} to ${recipientName} at ${client.client_name}`,
            };

            // Update the existing job detail record for email sending
            await jobService.updateJobDetailRecord(
              emailDetailId,
              'completed',
              emailCompleteDetails
            );
            emailDetailId = undefined;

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

          }

        } catch (error) {
          console.log('failed to process invoice:', error);
          const invoice = await getInvoiceRow(tenantId, invoiceId).catch(() => undefined);
          const client = invoice ? await getClientRow(tenantId, invoice.client_id).catch(() => undefined) : undefined;
          const invoiceNumber = invoice?.invoice_number || invoiceId;
          const clientName = client?.client_name || 'Unknown Client';

          const errorMessage = error instanceof Error ? error.message : 'Unknown error';
          const contextualError = `Failed to process Invoice #${invoiceNumber} for ${clientName}: ${errorMessage}`;
          
          // Record the failure in job_details
          // Update existing job detail records to failed status
          if (pdfDetailId) {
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
                ...delayMetadata,
                error: contextualError,
                invoiceId,
                invoiceNumber,
                clientName
              }
            );
          }

          await jobService.updateJobStatus(jobServiceId, JobStatus.Failed, {
            tenantId,
            pgBossJobId,
            forwardedExecutionId: data.forwardedExecutionId,
            error: contextualError
          });
          throw error;
        }
      }

      if (!delays.length) {
        await jobService.updateJobStatus(jobServiceId, JobStatus.Completed, {
          tenantId,
          pgBossJobId,
          forwardedExecutionId: data.forwardedExecutionId,
          details: `Successfully processed ${invoiceIds.length} invoice(s)`
        });
      }

    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';

      await jobService.updateJobStatus(jobServiceId, JobStatus.Failed, {
        error: errorMessage,
        tenantId,
        pgBossJobId,
        forwardedExecutionId: data.forwardedExecutionId,
      });
      throw error;
    }

    // Request the normal runner retry after sending the rest of the batch.
    if (delays.length) {
      throw new Error(delays.join(' '));
    }
  }
}
