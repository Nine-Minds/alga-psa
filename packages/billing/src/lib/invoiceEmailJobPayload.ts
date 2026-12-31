import type { InvoiceCopyOverrides } from '@alga-psa/shared/billingClients/invoiceCopyRecipientRules';

/**
 * The invoice-email job payload contract, in one place.
 *
 * Authorisation is NOT done here: every caller must already have established
 * its own right to send — the internal MSP path through the `invoice:send`
 * capability, the client portal through invoice ownership. This module exists
 * so those two entry points cannot drift apart as the job handler's
 * expectations change, and it stays free of service imports so it can be
 * imported (and tested) without pulling in the billing action layer.
 */
export type InvoiceEmailDeliveryMode = 'automatic' | 'local' | 'delegated' | 'nonpayment';
export type InvoiceEmailCommunicationKind = 'original' | 'revision' | 'reminder' | 'receipt';

export function isInvoicePaidReceipt(
  status: string | null | undefined,
  kind?: InvoiceEmailCommunicationKind,
  enforceCollectionSuppression = false,
): boolean {
  return status?.toLowerCase() === 'paid' && !(kind === 'reminder' && enforceCollectionSuppression);
}

/** What the sender changed about the copies, per invoice id. */
export type InvoiceCopyOptions = Record<string, InvoiceCopyOverrides>;

export type InvoiceEmailJobPayload = {
  invoiceIds: string[];
  tenantId: string;
  user_id: string;
  senderId?: string;
  deliveryMode?: InvoiceEmailDeliveryMode;
  communicationKind?: InvoiceEmailCommunicationKind;
  isResend?: boolean;
  copyOverrides?: InvoiceCopyOptions;
  /** False: only the main recipient gets the email. Absent means the client's copy recipients get it too. */
  includeCopies?: boolean;
  steps: Array<{
    stepName: string;
    type: 'pdf_generation' | 'email_sending';
    metadata: { invoiceId: string; tenantId: string };
  }>;
  metadata: { user_id: string; invoice_count: number; tenantId: string };
};

export function buildInvoiceEmailJobPayload(options: {
  tenant: string;
  userId: string;
  invoiceIds: string[];
  senderId?: string;
  deliveryMode?: InvoiceEmailDeliveryMode;
  communicationKind?: InvoiceEmailCommunicationKind;
  isResend?: boolean;
  copyOverrides?: InvoiceCopyOptions;
  includeCopies?: boolean;
  /** Human-readable invoice label used in step names; defaults to the invoice id. */
  labelFor?: (invoiceId: string) => string;
}): InvoiceEmailJobPayload {
  const { tenant, userId, invoiceIds, senderId, deliveryMode, communicationKind, isResend, copyOverrides, includeCopies, labelFor } = options;
  const steps: InvoiceEmailJobPayload['steps'] = invoiceIds.flatMap((invoiceId) => {
    const label = labelFor ? labelFor(invoiceId) : `Invoice ${invoiceId}`;
    return [
      {
        stepName: `PDF Generation for ${label}`,
        type: 'pdf_generation' as const,
        metadata: { invoiceId, tenantId: tenant },
      },
      {
        stepName: `Email Sending for ${label}`,
        type: 'email_sending' as const,
        metadata: { invoiceId, tenantId: tenant },
      },
    ];
  });

  return {
    invoiceIds,
    tenantId: tenant,
    user_id: userId,
    ...(senderId ? { senderId } : {}),
    ...(deliveryMode ? { deliveryMode } : {}),
    ...(communicationKind ? { communicationKind } : {}),
    ...(isResend ? { isResend: true } : {}),
    ...(copyOverrides && Object.keys(copyOverrides).length > 0 ? { copyOverrides } : {}),
    ...(includeCopies === false ? { includeCopies: false } : {}),
    steps,
    metadata: { user_id: userId, invoice_count: invoiceIds.length, tenantId: tenant },
  };
}
