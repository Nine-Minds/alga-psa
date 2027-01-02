'use server';

import logger from '@alga-psa/core/logger';
import { createTenantKnex, tenantDb } from '@alga-psa/db';
import { fetchTenantParty } from '../lib/adapters/tenantPartyAdapter';
import { getInvoiceForRendering } from './invoiceQueries';
import { isNumberPendingExternal } from '../services/accountingSync/invoiceNumberSource';
import { createPDFGenerationService, publishGeneratedDocumentsToClient } from '../services/pdfGenerationService';
import { StorageService } from '@alga-psa/storage/StorageService';
import { StaticTemplateProcessor, TenantEmailService } from '@alga-psa/email';
import { formatCurrency, formatCurrencyFromMinorUnits, formatLocalizedCalendarDate, isValidEmail, enqueueImmediateJob } from '@alga-psa/core';
import { resolveEmailLocale } from '@alga-psa/notifications/notifications/emailLocaleResolver';
import Handlebars from 'handlebars';
import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { isMspPrincipalUserType } from '@alga-psa/types';
import { actionError, permissionError } from '@alga-psa/ui/lib/errorHandling';
import { getClientById } from '@alga-psa/shared/billingClients/clients';
import {
  InvoiceCopyRecipientError,
  assertValidInvoiceCopyOverrides,
  buildInvoiceCc,
  resolveInvoiceCopyRecipients,
  type InvoiceCopy,
  type InvoiceCopySource,
} from '@alga-psa/shared/billingClients/invoiceCopyRecipients';
import { resolveInvoiceBillingRecipient } from '../services/invoiceBillingRecipientService';
import { ensureInvoiceEmailLinks, insertBeforeBodyClose } from '../services/ensureInvoiceEmailLinks';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import { getInvoiceEmailLinkContext } from './invoiceEmailLinkContext';
import {
  getAlgaPayInvoiceEmailCollection,
  hasAlgaPayPendingPayment,
  hasAlgaPayRepaymentHold,
} from '../services/algapay/hostedLinkResolver';
import { authorizeInvoicesForZip } from '../lib/invoiceZipAuthorization';
import { buildInvoiceEmailJobPayload, isInvoicePaidReceipt, type InvoiceCopyOptions } from '../lib/invoiceEmailJobPayload';
import {
  AlgaPayDeliveryOwnerConflictError,
  createKnexAlgaPaySyncStore,
  executeDelegatedInvoiceDelivery,
  finalizeLocalInvoiceDeliveryOutcome,
  isAlgaPayFlagEnabled,
  isAlreadyAcknowledgedDeliveryRetry,
  prepareAlgaPayDeliveryRecord,
  resolveInitialInvoiceEmailBalance,
  resolveInvoiceDeliveryPlan,
  type AlgaPayDeliveryIncompatibilityCode,
  type AlgaPayDeliveryRouteDecision,
  type InvoiceDeliveryOptions,
  type ResolvedInvoiceDeliveryPlan,
} from '../services/algapay';
import type { AlgapayDeliveryRecordRow } from '@alga-psa/db';
import type { Knex } from 'knex';

interface InitialJobData {
  requesterId: string;
  user_id: string;
  tenantId: string;
  invoiceIds: string[];
  senderId?: string;
  steps: Array<{ stepName: string; type: string; metadata: Record<string, unknown> }>;
  metadata: {
    user_id: string;
    invoice_count: number;
    tenantId: string;
  };
  [key: string]: unknown;
}

const INVOICE_ZIP_SCHEDULE_FAILURE = 'Failed to start invoice PDF generation. Please try again.';
const INVOICE_EMAIL_SCHEDULE_FAILURE = 'Failed to start invoice email sending. Please try again.';
const INVOICE_EMAIL_RECIPIENT_FAILURE = 'Failed to load recipient information for this invoice.';
const INVOICE_EMAIL_SEND_FAILURE = 'Failed to send invoice email. Please try again.';
const INVOICE_SEND_CAPABILITY = { resource: 'invoice', action: 'send' } as const;

export type InvoiceJobActionError =
  | { readonly actionError: string }
  | { readonly permissionError: string };

export type ScheduleInvoiceJobResult =
  | { jobId: string }
  | InvoiceJobActionError;


function isInvoiceJobActionError(value: unknown): value is InvoiceJobActionError {
  return Boolean(
    value &&
      typeof value === 'object' &&
      (
        typeof (value as { actionError?: unknown }).actionError === 'string' ||
        typeof (value as { permissionError?: unknown }).permissionError === 'string'
      ),
  );
}

function getInvoiceJobActionErrorMessage(error: InvoiceJobActionError): string {
  return 'permissionError' in error ? error.permissionError : error.actionError;
}

/** Refused as a whole, before any invoice is sent or queued. */
function invoiceCopyOptionsError(copyOptions: InvoiceCopyOptions | undefined): InvoiceJobActionError | null {
  try {
    Object.values(copyOptions ?? {}).forEach(assertValidInvoiceCopyOverrides);
    return null;
  } catch (error) {
    if (!(error instanceof InvoiceCopyRecipientError)) throw error;
    return actionError(
      error.message,
      error.code === 'limit_exceeded'
        ? 'msp/invoicing:errors.copies.limit'
        : 'msp/invoicing:errors.copies.invalidEmail',
      error.params,
    );
  }
}

export const scheduleInvoiceZipAction = withAuth(async (
  user,
  { tenant },
  invoiceIds: string[]
): Promise<ScheduleInvoiceJobResult> => {
  try {
    // The billing read check reads the published billing-area rules, so a failure to load them is
    // retryable like the narrowing below rather than an unhandled error.
    if (!await hasPermission(user, 'billing', 'read')) {
      return permissionError('Permission denied: billing read required', 'msp/billing:errors.permissions.billingRead');
    }
    // The portal has its own single-invoice download.
    if (!isMspPrincipalUserType(user.user_type)) {
      return permissionError('Permission denied: operation not available in client portal', 'msp/billing:errors.permissions.clientPortalUnavailable');
    }

    if (!invoiceIds || invoiceIds.length === 0) {
      return actionError('Select at least one invoice to generate PDFs.', 'msp/invoicing:errors.jobs.selectInvoicesPdf');
    }
    const uniqueInvoiceIds = [...new Set(invoiceIds)];

    const { knex } = await createTenantKnex();
    if (!await authorizeInvoicesForZip(knex, tenant, user, uniqueInvoiceIds)) {
      return permissionError('Permission denied: invoice access denied', 'msp/invoicing:errors.permissions.invoiceAccess');
    }

    const steps = [
      ...uniqueInvoiceIds.map((id, index) => ({
        stepName: `Process Invoice ${index + 1}`,
        type: 'invoice_processing',
        metadata: { invoiceId: id, tenantId: tenant },
      })),
      {
        stepName: 'Create ZIP Archive',
        type: 'zip_creation',
        metadata: { tenantId: tenant },
      },
    ];

    const jobData: InitialJobData = {
      requesterId: user.user_id,
      user_id: user.user_id,
      tenantId: tenant,
      invoiceIds: uniqueInvoiceIds,
      steps,
      metadata: {
        user_id: user.user_id,
        invoice_count: uniqueInvoiceIds.length,
        tenantId: tenant,
      },
    };

    const { jobId, scheduledJobId } = await enqueueImmediateJob('invoice_zip', jobData);
    if (!scheduledJobId) {
      return actionError(INVOICE_ZIP_SCHEDULE_FAILURE, 'msp/invoicing:errors.jobs.schedulePdfFailed');
    }
    return { jobId };
  } catch (error) {
    logger.error('Failed to schedule invoice zip job', {
      error,
      userId: user.user_id,
      invoiceIds,
    });

    return actionError(INVOICE_ZIP_SCHEDULE_FAILURE, 'msp/invoicing:errors.jobs.schedulePdfFailed');
  }
});

/** Shown when a client-facing send is attempted before Xero has numbered the invoice. */
const INVOICE_NUMBER_PENDING_SEND_MESSAGE =
  'This invoice is waiting for its invoice number from Xero. Export it to Xero, or wait for the next sync, before sending it.';
const INVOICE_NUMBER_PENDING_SEND_KEY = 'msp/invoicing:errors.jobs.invoiceNumberPending';

export const scheduleInvoiceEmailAction = withAuth(async (
  user,
  { tenant },
  invoiceIds: string[],
  senderId?: string,
  deliveryOptions?: InvoiceDeliveryOptions,
  copyOptions?: InvoiceCopyOptions
): Promise<ScheduleInvoiceJobResult> => {
  if (!await hasPermission(user, INVOICE_SEND_CAPABILITY.resource, INVOICE_SEND_CAPABILITY.action)) {
    return permissionError('Permission denied: invoice send required', 'msp/invoicing:errors.permissions.invoiceSend');
  }

  if (!invoiceIds || invoiceIds.length === 0) {
    return actionError('Select at least one invoice to email.', 'msp/invoicing:errors.jobs.selectInvoicesEmail');
  }
  const copyError = invoiceCopyOptionsError(copyOptions);
  if (copyError) return copyError;
  const { knex } = await createTenantKnex();

  const invoiceDetails: Array<{ invoiceId: string; invoiceNumber: string; clientName: string }> = [];
  for (const invoiceId of invoiceIds) {
    const invoice = await getInvoiceForRendering(invoiceId);
    if (isInvoiceJobActionError(invoice)) {
      return invoice;
    }
    if (!invoice) {
      return actionError(`Invoice ${invoiceId} was not found.`, 'msp/invoicing:errors.invoice.notFoundNumbered', { invoiceId });
    }
    if (isNumberPendingExternal(invoice)) {
      return actionError(INVOICE_NUMBER_PENDING_SEND_MESSAGE, INVOICE_NUMBER_PENDING_SEND_KEY);
    }
    const client = await getClientById(knex, tenant, invoice.client_id);
    if (!client) {
      return actionError(
        `Client not found for invoice ${invoice.invoice_number}.`,
        'msp/invoicing:errors.invoice.clientNotFoundForInvoice',
        { invoiceNumber: invoice.invoice_number },
      );
    }
    invoiceDetails.push({
      invoiceId,
      invoiceNumber: invoice.invoice_number,
      clientName: client.client_name,
    });
  }

  const labels = new Map(invoiceDetails.map((d) => [d.invoiceId, `Invoice #${d.invoiceNumber} (${d.clientName})`]));
  const jobData = buildInvoiceEmailJobPayload({
    tenant,
    userId: user.user_id,
    invoiceIds,
    senderId,
    ...(deliveryOptions?.deliveryMode ? { deliveryMode: deliveryOptions.deliveryMode } : {}),
    ...(deliveryOptions?.isResend ? { isResend: true } : {}),
    communicationKind: deliveryOptions?.communicationKind,
    ...(copyOptions ? { copyOverrides: copyOptions } : {}),
    labelFor: (invoiceId) => labels.get(invoiceId) ?? `Invoice ${invoiceId}`,
  });

  try {
    const { jobId, scheduledJobId } = await enqueueImmediateJob('invoice_email', jobData);
    if (!scheduledJobId) {
      return actionError(INVOICE_EMAIL_SCHEDULE_FAILURE, 'msp/invoicing:errors.jobs.scheduleEmailFailed');
    }

    return { jobId };
  } catch (error) {
    logger.error('Failed to schedule invoice email job', {
      error,
      userId: user.user_id,
      invoiceIds,
      invoiceDetails: invoiceDetails?.map((d) => ({
        invoiceNumber: d.invoiceNumber,
        clientName: d.clientName,
      })),
    });
    return actionError(INVOICE_EMAIL_SCHEDULE_FAILURE, 'msp/invoicing:errors.jobs.scheduleEmailFailed');
  }
});

export interface InvoiceEmailRecipientInfo {
  invoiceId: string;
  invoiceNumber: string;
  clientName: string;
  /** Lowercased invoice status; the dialog uses it to say "paid receipt" / "voided". */
  invoiceStatus: string;

  recipientEmail: string;
  recipientName: string;
  recipientSource:
    | 'profile_billing_contact'
    | 'profile_billing_email'
    | 'profile_location'
    | 'billing_contact'
    | 'billing_email'
    | 'billing_location'
    | 'default_location'
    | 'client_email'
    | 'none';

  /** Who gets a copy, including the ones that would be skipped and why. */
  copies: InvoiceCopy[];
  copiesSource: InvoiceCopySource;

  totalAmount: string;
  currencyCode: string;
  dueDate: string | null;
  invoiceDate: string | null;

  /**
   * The profile this invoice bills, named so the operator can tell a right
   * address from a surprising one before sending. Null means the invoice
   * carries no profile and bills the client itself.
   */
  billingProfileName: string | null;
  /** D6 — only a segmented client is told about profiles at all. */
  clientHasMultipleBillingProfiles: boolean;

  companyName: string;
  fromEmail: string;
  /** Existing AlgaPay original-communication delivery status when `alga-pay` is enabled. */
  existingDeliveryStatus?: string | null;
  /** Existing AlgaPay original-communication owner when `alga-pay` is enabled. */
  existingDeliveryOwner?: 'psa' | 'algapay' | null;
  /** Number of previous intentional resends on the original communication. */
  existingResendCount?: number;
}

export interface GetInvoiceEmailRecipientsResult {
  recipients: InvoiceEmailRecipientInfo[];
  errors: Array<{ invoiceId: string; error: string; messageKey?: string }>;
}

export const getInvoiceEmailRecipientAction = withAuth(async (
  user,
  { tenant },
  invoiceIds: string[]
): Promise<GetInvoiceEmailRecipientsResult | InvoiceJobActionError> => {
  if (!await hasPermission(user, 'billing', 'read')) {
    return permissionError('Permission denied: billing read required', 'msp/billing:errors.permissions.billingRead');
  }
  const { knex } = await createTenantKnex();

  if (!invoiceIds || invoiceIds.length === 0) {
    return actionError('Select at least one invoice.', 'msp/invoicing:errors.jobs.selectInvoices');
  }

  const recipients: InvoiceEmailRecipientInfo[] = [];
  const errors: Array<{ invoiceId: string; error: string; messageKey?: string }> = [];

  const fromEmail = process.env.EMAIL_FROM || 'noreply@example.com';

  const tenantParty = await fetchTenantParty(knex, tenant);
  const companyName = tenantParty?.name || 'Your Company';
  const algaPayEnabled = await isAlgaPayFlagEnabled({ tenantId: tenant, userId: user.user_id }).catch(
    () => false,
  );
  const algaPaySyncStore = algaPayEnabled ? createKnexAlgaPaySyncStore(knex) : null;

  for (const invoiceId of invoiceIds) {
    try {
      const invoice = await getInvoiceForRendering(invoiceId);
      if (isInvoiceJobActionError(invoice)) {
        errors.push({ invoiceId, error: getInvoiceJobActionErrorMessage(invoice) });
        continue;
      }
      if (!invoice || !invoice.invoice_number) {
        errors.push({ invoiceId, error: `Invoice not found` });
        continue;
      }
      // Report it before the user presses Send: sendInvoiceEmailAction refuses it
      // anyway, and the dialog would otherwise list it as ready to send.
      if (isNumberPendingExternal(invoice)) {
        errors.push({ invoiceId, error: INVOICE_NUMBER_PENDING_SEND_MESSAGE, messageKey: INVOICE_NUMBER_PENDING_SEND_KEY });
        continue;
      }

      const client = await getClientById(knex, tenant, invoice.client_id);
      if (!client) {
        errors.push({ invoiceId, error: `Client not found` });
        continue;
      }

      const resolved = await resolveInvoiceBillingRecipient({
        knexOrTrx: knex,
        tenantId: tenant,
        clientId: invoice.client_id,
        billingProfileId: invoice.billing_profile_id ?? null,
      });

      let recipientEmail = resolved.recipientEmail;
      let recipientName = resolved.recipientName || client.client_name;
      let recipientSource: InvoiceEmailRecipientInfo['recipientSource'] = resolved.recipientSource;
      const { copies, source: copiesSource } = await resolveInvoiceCopyRecipients({
        knexOrTrx: knex,
        tenantId: tenant,
        clientId: invoice.client_id,
        billingProfileId: invoice.billing_profile_id ?? null,
        toEmail: recipientEmail,
      });

      const currencyCode = (invoice as any).currencyCode || 'USD';
      // Currency decision: amounts follow the RECIPIENT's locale (as quote emails
      // do), so only separators/symbol placement change. The currency code stays
      // the invoice's, keeping the amount unambiguous. Dates use the same locale.
      const recipientLocale = await resolveEmailLocale(tenant, {
        email: recipientEmail,
        userType: 'client',
        clientId: client.client_id,
      });
      // LEVERAGE: pattern currency-minor-units — hard-coded /100 assumes a 2-digit currency; display/compute formatting should go through formatCurrencyFromMinorUnits (alga0002091 follow-up) (also 1 more identical site(s) in this file)
      const totalAmount = formatCurrency((invoice.total_amount - (invoice.credit_applied ?? 0)) / 100, recipientLocale, currencyCode);

      const invoiceDate = invoice.invoice_date
        ? formatLocalizedCalendarDate(invoice.invoice_date, recipientLocale)
        : null;

      const dueDate = invoice.due_date
        ? formatLocalizedCalendarDate(invoice.due_date, recipientLocale)
        : null;

      let existingDelivery: {
        existingDeliveryStatus?: string | null;
        existingDeliveryOwner?: 'psa' | 'algapay' | null;
        existingResendCount?: number;
      } = {};
      if (algaPaySyncStore) {
        try {
          const delegation = await algaPaySyncStore.findDelegationByInvoiceId(tenant, invoiceId);
          if (delegation) {
            const record = await algaPaySyncStore.findDeliveryRecordByCommunication(
              tenant,
              delegation.connection_id,
              delegation.delegation_id,
              'original',
            );
            if (record) {
              existingDelivery = {
                existingDeliveryStatus: record.status,
                existingDeliveryOwner: record.owner,
                existingResendCount: record.resend_count,
              };
            }
          }
        } catch {
          // Non-fatal: recipient preview still loads if AlgaPay lookup fails.
        }
      }

      recipients.push({
        invoiceId,
        invoiceNumber: invoice.invoice_number,
        clientName: client.client_name,
        invoiceStatus: (invoice.status ?? '').toLowerCase(),
        recipientEmail,
        recipientName,
        recipientSource,
        copies,
        copiesSource,
        totalAmount,
        currencyCode,
        dueDate,
        invoiceDate,
        billingProfileName: invoice.billing_profile_name ?? null,
        clientHasMultipleBillingProfiles: Boolean(invoice.client_has_multiple_billing_profiles),
        companyName,
        fromEmail,
        ...existingDelivery,
      });
    } catch (error) {
      logger.error('Failed to resolve invoice email recipient', {
        error,
        userId: user.user_id,
        invoiceId,
      });
      errors.push({
        invoiceId,
        error: INVOICE_EMAIL_RECIPIENT_FAILURE,
        messageKey: 'msp/invoicing:errors.jobs.recipientFailed',
      });
    }
  }

  return { recipients, errors };
});

export type SendInvoiceEmailRefusalReason =
  | 'invoice-cancelled'
  | 'invoice-nothing-due'
  | 'algapay-payment-pending'
  | 'algapay-credit-resolution-pending'
  | 'stripe-checkout-pending'
  | 'algapay-balance-refresh-pending'
  | 'algapay-reconciliation-required'
  | AlgaPayDeliveryIncompatibilityCode;

export interface SendInvoiceEmailResult {
  success: boolean;
  invoiceNumber: string;
  recipientEmail: string;
  /** Addresses that got a copy of the same message; absent when nobody did. */
  ccEmails?: string[];
  error?: string;
  messageKey?: string;
  /** Set (with `ok: false`) when the server refused to send; `error` is the sentence to show. */
  ok?: false;
  reason?: SendInvoiceEmailRefusalReason;
  /** Resolved communication owner when AlgaPay delivery routing is active. */
  deliveryOwner?: 'psa' | 'algapay';
  /** Stable send_reference recorded on `algapay_delivery_records`, if delegated. */
  sendReference?: string;
  /** Delivery status recorded after dispatch/acknowledgement. */
  deliveryStatus?: string;
}

const INVOICE_CANCELLED_REFUSAL = 'This invoice has been voided, so it cannot be emailed.';

export interface SendInvoiceEmailsResult {
  results: SendInvoiceEmailResult[];
  successCount: number;
  failureCount: number;
}

interface InvoiceEmailTemplate {
  subject: string;
  html_content: string;
  text_content: string;
}

// English fallback for 'invoice-receipt-email', used only if no tenant or system
// receipt template exists in any locale.
const PAID_RECEIPT_TEMPLATE: InvoiceEmailTemplate = {
  subject: 'Receipt for paid invoice {{invoice.number}} from {{company.name}}',
  html_content: `
    <p>Dear {{recipient.name}},</p>
    <p>Invoice {{invoice.number}}{{#unless invoice.verifiedReceipt}} for {{invoice.amount}}{{/unless}} has been paid. Thank you! Your receipt is attached.</p>
    {{#if invoice.verifiedReceipt}}<p>Amount Paid: {{invoice.amount}}</p>{{/if}}
    {{#if customMessage}}<p><strong>Note:</strong> {{customMessage}}</p>{{/if}}
    <p>Best regards,<br>{{company.name}}</p>
  `,
  text_content: `Dear {{recipient.name}},

Invoice {{invoice.number}}{{#unless invoice.verifiedReceipt}} for {{invoice.amount}}{{/unless}} has been paid. Thank you! Your receipt is attached.

{{#if invoice.verifiedReceipt}}Amount Paid: {{invoice.amount}}
{{/if}}
{{#if customMessage}}Note: {{customMessage}}{{/if}}

Best regards,
{{company.name}}`,
};

type InvoiceEmailTemplateName = 'invoice-email' | 'invoice-receipt-email';

async function getInvoiceEmailTemplate(
  knex: Knex | Knex.Transaction,
  tenant: string,
  locale: string = 'en',
  templateName: InvoiceEmailTemplateName = 'invoice-email'
): Promise<InvoiceEmailTemplate> {
  const db = tenantDb(knex, tenant);
  // Try tenant template in requested locale
  let template = await db.table('tenant_email_templates')
    .where({
      name: templateName,
      language_code: locale,
    })
    .first();

  // Fall back to tenant English template
  if (!template && locale !== 'en') {
    template = await db.table('tenant_email_templates')
      .where({
        name: templateName,
        language_code: 'en',
      })
      .first();
  }

  // Fall back to system template in requested locale
  if (!template) {
    template = await db.table('system_email_templates')
      .where({
        name: templateName,
        language_code: locale,
      })
      .first();
  }

  // Fall back to system English template
  if (!template && locale !== 'en') {
    template = await db.table('system_email_templates')
      .where({
        name: templateName,
        language_code: 'en',
      })
      .first();
  }

  if (!template) {
    if (templateName === 'invoice-receipt-email') return PAID_RECEIPT_TEMPLATE;
    return {
      subject: 'Invoice {{invoice.number}} from {{company.name}}',
      html_content: `
        <p>Dear {{recipient.name}},</p>
        <p>Please find attached your invoice {{invoice.number}} for {{invoice.amount}}.</p>
        {{#if customMessage}}<p><strong>Note:</strong> {{customMessage}}</p>{{/if}}
        <p>Thank you for your business!</p>
        <p>Best regards,<br>{{company.name}}</p>
      `,
      text_content: `Dear {{recipient.name}},

Please find attached your invoice {{invoice.number}} for {{invoice.amount}}.

{{#if customMessage}}Note: {{customMessage}}{{/if}}

Thank you for your business!

Best regards,
{{company.name}}`,
    };
  }

  return {
    subject: template.subject,
    html_content: template.html_content,
    text_content: template.text_content,
  };
}

export const sendInvoiceEmailAction = withAuth(async (
  user,
  { tenant },
  invoiceIds: string[],
  customMessage?: string,
  senderId?: string,
  deliveryOptions?: InvoiceDeliveryOptions,
  copyOptions?: InvoiceCopyOptions
): Promise<SendInvoiceEmailsResult | InvoiceJobActionError> => {
  if (!await hasPermission(user, INVOICE_SEND_CAPABILITY.resource, INVOICE_SEND_CAPABILITY.action)) {
    return permissionError('Permission denied: invoice send required', 'msp/invoicing:errors.permissions.invoiceSend');
  }
  const { knex } = await createTenantKnex();

  if (!invoiceIds || invoiceIds.length === 0) {
    return actionError('Select at least one invoice to email.', 'msp/invoicing:errors.jobs.selectInvoicesEmail');
  }
  const copyError = invoiceCopyOptionsError(copyOptions);
  if (copyError) return copyError;

  const pdfService = createPDFGenerationService(tenant);
  const results: SendInvoiceEmailResult[] = [];

  const tenantParty = await fetchTenantParty(knex, tenant);
  const companyName = tenantParty?.name || 'Your Company';

  for (const invoiceId of invoiceIds) {
    try {
      const invoice = await getInvoiceForRendering(invoiceId);
      if (isInvoiceJobActionError(invoice)) {
        results.push({
          success: false,
          invoiceNumber: invoiceId,
          recipientEmail: '',
          error: getInvoiceJobActionErrorMessage(invoice),
        });
        continue;
      }
      if (!invoice || !invoice.invoice_number) {
        results.push({
          success: false,
          invoiceNumber: invoiceId,
          recipientEmail: '',
          error: `Invoice ${invoiceId} not found`,
        });
        continue;
      }

      // A provisional number must never reach the client: the PDF issued with it
      // would be frozen with the wrong number.
      if (isNumberPendingExternal(invoice)) {
        results.push({
          success: false,
          invoiceNumber: invoice.invoice_number,
          recipientEmail: '',
          error: INVOICE_NUMBER_PENDING_SEND_MESSAGE,
        });
        continue;
      }

      // A voided invoice documents nothing. Refuse before any PDF is rendered
      // or email logged; there is deliberately no override.
      if ((invoice.status ?? '').toLowerCase() === 'cancelled') {
        results.push({
          success: false,
          ok: false,
          reason: 'invoice-cancelled',
          invoiceNumber: invoice.invoice_number,
          recipientEmail: '',
          error: INVOICE_CANCELLED_REFUSAL,
          messageKey: 'msp/invoicing:sendEmail.invoiceCancelledRefusal',
        });
        continue;
      }

      // Suppress reminder/collection emails while an AlgaPay payment (e.g. ACH) is
      // actively processing settlement.
      if (deliveryOptions?.communicationKind !== 'receipt' && await hasAlgaPayPendingPayment(knex, tenant, invoiceId)) {
        results.push({
          success: false,
          ok: false,
          reason: 'algapay-payment-pending',
          invoiceNumber: invoice.invoice_number,
          recipientEmail: '',
          error: 'A payment is currently pending settlement in AlgaPay for this invoice, so reminders are suppressed.',
        });
        continue;
      }
      const initialBalance = await resolveInitialInvoiceEmailBalance(knex, tenant, invoiceId);
      if (initialBalance.held === true) {
        results.push({
          success: false,
          ok: false,
          reason: initialBalance.reason,
          invoiceNumber: invoice.invoice_number,
          recipientEmail: '',
          error: initialBalance.message,
        });
        continue;
      }
      const communicationKind = deliveryOptions?.communicationKind;
      const algaPayEnabled = await isAlgaPayFlagEnabled({
        tenantId: tenant,
        userId: user.user_id,
      });
      const readCollection = async () => {
        if (!algaPayEnabled) {
          if (communicationKind !== 'receipt' && await hasAlgaPayRepaymentHold(knex, tenant, invoiceId)) {
            throw new Error('Invoice email is suppressed while repayment collection is held.');
          }
          return null;
        }
        const collection = await getAlgaPayInvoiceEmailCollection(knex, tenant, invoiceId, communicationKind);
        if (collection.reason) {
          throw new Error(`Invoice email cannot be sent while collection is blocked (${collection.reason}). Refresh the invoice before retrying.`);
        }
        return collection;
      };
      const initialCollection = await readCollection();
      // The invoice snapshot can predate credit recovery. When recovery supplied
      // a current balance, its receipt amount decides whether this is settled.
      const isPaidReceipt = initialCollection?.isPaidReceipt ?? (initialBalance.balanceDueMinor === undefined
        ? isInvoicePaidReceipt(invoice.status, communicationKind)
        : initialBalance.paidReceiptAmountMinor !== undefined);
      if (communicationKind === 'receipt' && !isPaidReceipt) {
        throw new Error('A receipt requires a settled invoice.');
      }
      const verifyDelivery = async () => {
        const collection = await readCollection();
        if (collection && collection.isPaidReceipt !== isPaidReceipt) {
          throw new Error('Invoice collection changed while preparing the email. Refresh the invoice before retrying.');
        }
        return collection;
      };

      const client = await getClientById(knex, tenant, invoice.client_id);
      if (!client) {
        results.push({
          success: false,
          invoiceNumber: invoice.invoice_number,
          recipientEmail: '',
          error: `Client not found for invoice ${invoice.invoice_number}`,
        });
        continue;
      }

      const resolved = await resolveInvoiceBillingRecipient({
        knexOrTrx: knex,
        tenantId: tenant,
        clientId: invoice.client_id,
        billingProfileId: invoice.billing_profile_id ?? null,
      });

      let recipientEmail = resolved.recipientEmail;
      let recipientName = resolved.recipientName || client.client_name;

      if (!isValidEmail(recipientEmail)) {
        results.push({
          success: false,
          invoiceNumber: invoice.invoice_number,
          recipientEmail: recipientEmail || '',
          error: `No valid email address found for ${client.client_name}`,
        });
        continue;
      }

      // Resolve shared S8 delivery policy BEFORE PDF generation or mail transport.
      // When the `alga-pay` flag is OFF (default) or the tenant has no AlgaPay
      // connection/delegation, `plan.active` is false and today's send path runs unchanged.
      const deliveryPlan = await resolveInvoiceDeliveryPlan({
        knex,
        tenant,
        userId: user.user_id,
        invoice: {
          invoice_id: invoice.invoice_id,
          invoice_number: invoice.invoice_number,
          client_id: invoice.client_id,
          billing_profile_id: invoice.billing_profile_id ?? null,
          status: invoice.status,
          payment_method: invoice.payment_method ?? null,
        },
        senderId,
        algaPayEnabled,
        options: isPaidReceipt && algaPayEnabled
          ? { ...deliveryOptions, deliveryMode: 'nonpayment', communicationKind: 'receipt' }
          : initialCollection?.suppressPaymentLink
            ? { ...deliveryOptions, deliveryMode: 'nonpayment' }
            : deliveryOptions,
      });

      let activeDeliveryPlan:
        | (Extract<ResolvedInvoiceDeliveryPlan, { active: true }> & {
            decision: Extract<AlgaPayDeliveryRouteDecision, { ok: true }>;
          })
        | null = null;
      if (deliveryPlan.active === true) {
        const decision = deliveryPlan.decision;
        if (decision.ok === false) {
          results.push({
            success: false,
            ok: false,
            reason: decision.code,
            invoiceNumber: invoice.invoice_number,
            recipientEmail,
            error: decision.message,
            messageKey: decision.messageKey,
          });
          continue;
        }
        activeDeliveryPlan = { ...deliveryPlan, decision };
      }

      const recipientLocale = await resolveEmailLocale(tenant, {
        email: recipientEmail,
        userType: 'client',
        clientId: client.client_id,
      });

      // Authorized AlgaPay delegated delivery (`owner: 'algapay'`):
      // Generate PDF (preserving invoice template assignment), dispatch via AlgaPay with
      // ambiguous-timeout GET recovery (zero duplicates, zero local fallback), and publish
      // documents to the client portal ONLY after delegated acknowledgement.
      if (
        activeDeliveryPlan &&
        activeDeliveryPlan.decision.owner === 'algapay' &&
        activeDeliveryPlan.delegation
      ) {
        logger.info('[sendInvoiceEmailAction] Generating PDF for delegated AlgaPay delivery', {
          invoiceId,
          invoiceNumber: invoice.invoice_number,
        });

        await pdfService.generateAndStore({
          invoiceId,
          invoiceNumber: invoice.invoice_number,
          version: 1,
          userId: user.user_id,
        });

        const delegated = await executeDelegatedInvoiceDelivery({
          knex,
          tenant,
          delegation: activeDeliveryPlan.delegation,
          communicationKind: activeDeliveryPlan.communicationKind,
          communicationKey: activeDeliveryPlan.communicationKey,
          recipientEmail,
          shareContactWithAlgaPay: activeDeliveryPlan.decision.shareContactWithAlgaPay,
          locale: recipientLocale,
          note: customMessage?.trim() || undefined,
          isResend: deliveryOptions?.isResend,
          sendReference: deliveryOptions?.sendReference,
          verifyCollection: async () => {
            const current = await verifyDelivery();
            if (current?.suppressPaymentLink || current?.delegation?.revision !== activeDeliveryPlan.delegation?.revision) {
              throw new Error('Invoice payment request changed. Refresh the invoice before retrying.');
            }
          },
        });

        if (delegated.acknowledged) {
          await publishGeneratedDocumentsToClient(tenant, 'invoice', invoiceId).catch((error) => {
            logger.warn('[sendInvoiceEmailAction] Failed to publish invoice document to client', {
              error,
              invoiceId,
            });
          });
        }

        results.push({
          success: true,
          invoiceNumber: invoice.invoice_number,
          recipientEmail,
          deliveryOwner: 'algapay',
          sendReference: delegated.record.send_reference,
          deliveryStatus: delegated.record.status,
        });
        continue;
      }

      // Copies go out only with an email we send ourselves: AlgaPay takes a single address.
      const { copies } = await resolveInvoiceCopyRecipients({
        knexOrTrx: knex,
        tenantId: tenant,
        clientId: invoice.client_id,
        billingProfileId: invoice.billing_profile_id ?? null,
        toEmail: recipientEmail,
      });
      const cc = buildInvoiceCc(copies, copyOptions?.[invoiceId], recipientEmail);

      // Prepare single-owner local delivery record (if this invoice has an AlgaPay delegation)
      // BEFORE sending so retries reuse the same send_reference and cross-owner switches fail closed.
      let localDeliveryRecord: AlgapayDeliveryRecordRow | null = null;
      if (
        activeDeliveryPlan &&
        activeDeliveryPlan.decision.owner === 'psa' &&
        activeDeliveryPlan.delegation
      ) {
        try {
          const syncStore = createKnexAlgaPaySyncStore(knex);
          const prepared = await prepareAlgaPayDeliveryRecord(syncStore, {
            tenant,
            connectionId: activeDeliveryPlan.delegation.connection_id,
            delegationId: activeDeliveryPlan.delegation.delegation_id,
            communicationKind: activeDeliveryPlan.communicationKind,
            communicationKey: activeDeliveryPlan.communicationKey,
            owner: 'psa',
            isResend: deliveryOptions?.isResend,
            sendReference: deliveryOptions?.sendReference,
          });
          localDeliveryRecord = prepared.record;

          // Idempotent retry of an already-acknowledged local send: do not send a duplicate email.
          if (isAlreadyAcknowledgedDeliveryRetry(prepared)) {
            await publishGeneratedDocumentsToClient(tenant, 'invoice', invoiceId).catch((error) => {
              logger.warn('[sendInvoiceEmailAction] Failed to publish invoice document to client', {
                error,
                invoiceId,
              });
            });
            results.push({
              success: true,
              invoiceNumber: invoice.invoice_number,
              recipientEmail,
              deliveryOwner: 'psa',
              sendReference: prepared.record.send_reference,
              deliveryStatus: prepared.record.status,
            });
            continue;
          }
        } catch (prepError) {
          if (prepError instanceof AlgaPayDeliveryOwnerConflictError) {
            results.push({
              success: false,
              ok: false,
              reason: prepError.code,
              invoiceNumber: invoice.invoice_number,
              recipientEmail,
              error: prepError.message,
              messageKey: 'msp/invoicing:sendEmail.deliveryErrors.communicationOwnerConflict',
            });
            continue;
          }
          throw prepError;
        }
      }

      logger.info('[sendInvoiceEmailAction] Generating PDF', {
        invoiceId,
        invoiceNumber: invoice.invoice_number,
      });

      const { file_id } = await pdfService.generateAndStore({
        invoiceId,
        invoiceNumber: invoice.invoice_number,
        version: 1,
        userId: user.user_id,
      });

      const { buffer } = await StorageService.downloadFile(file_id);

      const currencyCode = (invoice as any).currencyCode || 'USD';
      // Currency decision: amounts follow the RECIPIENT's locale (as quote emails
      // do), so only separators/symbol placement change. The currency code stays
      // the invoice's, keeping the amount unambiguous. Dates use the same locale.

      const invoiceDate = invoice.invoice_date
        ? formatLocalizedCalendarDate(invoice.invoice_date, recipientLocale)
        : 'N/A';

      const dueDate = invoice.due_date
        ? formatLocalizedCalendarDate(invoice.due_date, recipientLocale)
        : 'N/A';

      const rawLinkContext = await getInvoiceEmailLinkContext(tenant, {
        invoice_id: invoice.invoice_id,
        status: isPaidReceipt ? 'paid' : invoice.status,
        finalized_at: invoice.finalized_at,
        invoice_type: invoice.invoice_type,
        total_amount: invoice.total_amount,
        credit_applied: invoice.credit_applied,
        payment_method: invoice.payment_method ?? null,
      });

      if (rawLinkContext.deliveryHold) {
        results.push({
          success: false,
          ok: false,
          reason: rawLinkContext.deliveryHold.reason,
          invoiceNumber: invoice.invoice_number,
          recipientEmail: '',
          error: rawLinkContext.deliveryHold.message,
        });
        continue;
      }

      const suppressPaymentLink = isPaidReceipt || Boolean(activeDeliveryPlan?.decision.suppressPaymentLink);
      const linkContext = { ...rawLinkContext };
      if (suppressPaymentLink) linkContext.paymentUrl = undefined;

      const emailTemplate = await getInvoiceEmailTemplate(
        knex,
        tenant,
        recipientLocale,
        isPaidReceipt || rawLinkContext.paidReceiptAmountMinor !== undefined ? 'invoice-receipt-email' : 'invoice-email',
      );
      const currentCollection = await verifyDelivery();
      if (currentCollection?.suppressPaymentLink ||
          (currentCollection?.delegation && !linkContext.durablePaymentLink && linkContext.paymentUrl !== currentCollection.delegation.hosted_url)) {
        linkContext.paymentUrl = undefined;
      }
      const receiptAmounts = currentCollection?.receiptAmounts;
      const resolvedEmailAmount = receiptAmounts?.totalPaid ?? rawLinkContext.paidReceiptAmountMinor
        ?? currentCollection?.balanceDue ?? rawLinkContext.verifiedBalanceDueMinor
        ?? initialBalance.paidReceiptAmountMinor ?? initialBalance.balanceDueMinor;
      const totalAmount = resolvedEmailAmount === undefined
        ? formatCurrency((invoice.total_amount - (invoice.credit_applied ?? 0)) / 100, recipientLocale, currencyCode)
        : formatCurrencyFromMinorUnits(resolvedEmailAmount, recipientLocale, currencyCode);
      const templateContext = {
        invoice: {
          number: invoice.invoice_number,
          amount: totalAmount,
          verifiedReceipt: Boolean(receiptAmounts),
          invoiceDate,
          dueDate,
          paymentUrl: linkContext.paymentUrl || '',
          portalUrl: linkContext.portalUrl || '',
        },
        client: {
          name: client.client_name,
        },
        recipient: {
          name: recipientName,
          email: recipientEmail,
        },
        company: {
          name: companyName,
        },
        customMessage: customMessage || '',
      };

      // Subject and plain-text are not HTML — disable Handlebars' HTML escape
      // so characters like `"` in client/invoice names don't render as `&quot;`.
      const subject = Handlebars.compile(emailTemplate.subject, { noEscape: true })(templateContext);
      let renderedHtml = Handlebars.compile(emailTemplate.html_content)(templateContext);
      let renderedText = Handlebars.compile(emailTemplate.text_content, { noEscape: true })(templateContext);
      if (receiptAmounts && receiptAmounts.creditApplied > 0) {
        const { t } = await getServerTranslation(recipientLocale, 'msp/credits');
        const creditLine = t('expiration.creditsAppliedToInvoice', {
          amount: formatCurrencyFromMinorUnits(receiptAmounts.creditApplied, recipientLocale, currencyCode),
        });
        renderedHtml = insertBeforeBodyClose(renderedHtml, `<p>${Handlebars.escapeExpression(creditLine)}</p>`);
        renderedText = `${renderedText}

${creditLine}`;
      }

      // Tenant-authored templates may not reference the new variables. Append
      // missing CTAs so the email still carries the payment/portal links.
      const { html, text } = ensureInvoiceEmailLinks({
        html: renderedHtml,
        text: renderedText,
        paymentUrl: linkContext.paymentUrl,
        portalUrl: linkContext.portalUrl,
      });

      const result = await TenantEmailService.getInstance(tenant).sendEmail({
        tenantId: tenant,
        mailClass: 'billing',
        senderId,
        to: { email: recipientEmail, name: recipientName },
        ...(cc.length ? { cc } : {}),
        subject,
        html,
        text,
        templateProcessor: new StaticTemplateProcessor(subject, html, text),
        attachments: [
          {
            filename: `Invoice_${invoice.invoice_number}.pdf`,
            content: buffer,
            contentType: 'application/pdf',
          },
        ],
        entityType: 'invoice',
        entityId: invoiceId,
        userId: user.user_id,
      });

      logger.info('[sendInvoiceEmailAction] Sending email', {
        invoiceId,
        invoiceNumber: invoice.invoice_number,
        to: recipientEmail,
      });

      if (!result.success || result.queued) {
        if (localDeliveryRecord && activeDeliveryPlan && activeDeliveryPlan.delegation) {
          await finalizeLocalInvoiceDeliveryOutcome({
            knex,
            tenant,
            invoiceId,
            record: localDeliveryRecord,
            delegation: activeDeliveryPlan.delegation,
            reportToAlgaPay: activeDeliveryPlan.decision.reportToAlgaPay,
            outcome: result.queued ? 'delayed' : 'failed',
            providerMessageId: result.providerMessageId ?? result.messageId ?? null,
            locale: recipientLocale,
            reason: result.queued ? 'local_rate_limited_queued' : result.error,
          }).catch((recordErr) => {
            logger.warn('[sendInvoiceEmailAction] Failed to update AlgaPay local delivery record', {
              invoiceId,
              error: recordErr instanceof Error ? recordErr.message : String(recordErr),
            });
          });
        }
        throw new Error(result.error || 'Invoice email could not be sent.');
      }

      if (localDeliveryRecord && activeDeliveryPlan && activeDeliveryPlan.delegation) {
        const finalizedDelivery = await finalizeLocalInvoiceDeliveryOutcome({
          knex,
          tenant,
          invoiceId,
          record: localDeliveryRecord,
          delegation: activeDeliveryPlan.delegation,
          reportToAlgaPay: activeDeliveryPlan.decision.reportToAlgaPay,
          outcome: 'acknowledged',
          providerMessageId: result.providerMessageId ?? result.messageId ?? null,
          locale: recipientLocale,
        });
        localDeliveryRecord = finalizedDelivery.record;
      }

      // The invoice has now reached the client, so the filed document may be
      // shown in the client portal.
      await publishGeneratedDocumentsToClient(tenant, 'invoice', invoiceId).catch((error) => {
        logger.warn('[sendInvoiceEmailAction] Failed to publish invoice document to client', {
          error,
          invoiceId,
        });
      });

      results.push({
        success: true,
        invoiceNumber: invoice.invoice_number,
        recipientEmail,
        ...(cc.length ? { ccEmails: cc.map((copy) => copy.email) } : {}),
        ...(localDeliveryRecord
          ? {
              deliveryOwner: 'psa' as const,
              sendReference: localDeliveryRecord.send_reference,
              deliveryStatus: localDeliveryRecord.status,
            }
          : {}),
      });
    } catch (error) {
      logger.error('Failed to send invoice email', {
        error,
        userId: user.user_id,
        invoiceId,
      });
      results.push({
        success: false,
        invoiceNumber: invoiceId,
        recipientEmail: '',
        error: INVOICE_EMAIL_SEND_FAILURE,
        messageKey: 'msp/invoicing:errors.jobs.sendFailed',
      });
    }
  }

  const successCount = results.filter((r) => r.success).length;
  const failureCount = results.length - successCount;

  return { results, successCount, failureCount };
});
