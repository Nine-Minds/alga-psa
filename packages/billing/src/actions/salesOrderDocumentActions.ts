'use server';

import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { createTenantKnex } from '@alga-psa/db';
import { TenantEmailService } from '@alga-psa/email';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';

import { createPDFGenerationService, publishGeneratedDocumentsToClient, readGeneratedPdfForDelivery } from '../services/pdfGenerationService';
import { resolveInvoiceBillingRecipient } from '../services/invoiceBillingRecipientService';
import {
  buildSalesOrderConfirmationEmailContent,
  dedupeRecipients,
} from '../lib/salesOrderConfirmationEmail';
import {
  actionError,
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';

/**
 * Generate a Sales Order document (Phase 1: the standard Order Confirmation) as a PDF.
 * Returns the bytes as a plain number[] so it can cross the server-action / route boundary.
 * Lives in billing because the render pipeline does; inventory cannot depend on billing.
 */
export type SalesOrderDocumentType = 'sales-order' | 'packing-slip' | 'pick-list';
export type SalesOrderDocumentActionError = ActionMessageError | ActionPermissionError;

// Note: a 'use server' file may only export async functions (plus erased types) — no object/const
// exports, or Next throws "use server file can only export async functions".
export const downloadSalesOrderPDF = withAuth(
  async (
    user,
    { tenant },
    soId: string,
    documentType: SalesOrderDocumentType = 'sales-order',
  ): Promise<{ pdfData: number[]; soNumber: string; documentType: SalesOrderDocumentType } | SalesOrderDocumentActionError> => {
    const { t } = await getServerTranslation(undefined, 'features/inventory');

    if (!(await hasPermission(user, 'sales_order', 'read'))) {
      return permissionError(
        t(
          'salesOrders.errors.downloadPermissionDenied',
          'Permission denied: cannot download sales order documents',
        ),
      );
    }

    const { knex } = await createTenantKnex();
    const so = await knex('sales_orders').where({ tenant, so_id: soId }).first();
    if (!so) {
      return actionError(
        t('salesOrders.errors.notFound', 'Sales order not found'),
      );
    }

    const pdfBuffer = await renderStoredSalesOrderPdf(tenant, soId, documentType, user.user_id);

    return { pdfData: Array.from(pdfBuffer), soNumber: so.so_number, documentType };
  },
);

/**
 * File the Sales Order document (reusing an already-filed one) and hand back its bytes, so a
 * download and the emailed copy are the same stored artifact rather than two independent renders.
 */
async function renderStoredSalesOrderPdf(
  tenant: string,
  soId: string,
  documentType: SalesOrderDocumentType,
  userId: string,
): Promise<Buffer> {
  const pdfGenerationService = createPDFGenerationService(tenant);

  try {
    return await fileSalesOrderPdf(tenant, soId, documentType, userId);
  } catch (error) {
    // Filing is what makes the document findable, but it is not what the caller
    // asked for: an unavailable document store must not cost them the PDF.
    console.error('[salesOrderDocument] Falling back to an unfiled render:', error);
    return pdfGenerationService.generatePDF({
      salesOrderId: soId,
      salesOrderDocumentType: documentType,
      userId,
    });
  }
}

async function fileSalesOrderPdf(
  tenant: string,
  salesOrderId: string,
  salesOrderDocumentType: SalesOrderDocumentType,
  userId: string,
): Promise<Buffer> {
  const stored = await createPDFGenerationService(tenant).generateAndStore({
    salesOrderId, salesOrderDocumentType, userId,
  });
  return readGeneratedPdfForDelivery(stored);
}

/**
 * Resolve the recipient email(s) for a Sales Order: any explicitly-passed addresses, then the
 * client's billing recipient. An SO carries only a client_id — no contact of its own — so the
 * recipient is whoever `resolveInvoiceBillingRecipient` would send that client's invoice to
 * (billing contact, then clients.billing_email, then a billing or default location email).
 */
async function resolveSalesOrderRecipients(
  knex: any,
  tenant: string,
  clientId: string | null | undefined,
  explicit: string[] = [],
): Promise<{ recipients: string[]; clientName: string | null }> {
  const recipient = clientId
    ? await resolveInvoiceBillingRecipient({ knexOrTrx: knex, tenantId: tenant, clientId })
    : null;
  const recipients = dedupeRecipients([...explicit, recipient?.recipientEmail ?? '']);
  return { recipients, clientName: recipient?.clientName || null };
}

/**
 * Email the Sales Order confirmation to the client with the rendered PDF auto-attached (F205).
 * Best-effort send through the tenant's configured outbound provider, mirroring the quote send path.
 * Outward-facing, so it is an explicit user action (not a silent auto-send on confirm) and reports
 * the resolved recipients back for the UI to confirm.
 */
export const emailSalesOrderConfirmation = withAuth(
  async (
    user,
    { tenant },
    soId: string,
    opts?: { recipients?: string[]; message?: string },
  ): Promise<{ success: boolean; recipients: string[]; messageId?: string; error?: string }> => {
    const { t } = await getServerTranslation(undefined, 'features/inventory');

    if (!(await hasPermission(user, 'sales_order', 'update'))) {
      return {
        success: false,
        recipients: [],
        error: t(
          'salesOrders.errors.emailPermissionDenied',
          'Permission denied: cannot email sales order documents',
        ),
      };
    }

    const { knex } = await createTenantKnex();
    const so = await knex('sales_orders').where({ tenant, so_id: soId }).first();
    if (!so) {
      return {
        success: false,
        recipients: [],
        error: t('salesOrders.errors.notFound', 'Sales order not found'),
      };
    }

    const { recipients, clientName } = await resolveSalesOrderRecipients(
      knex,
      tenant,
      so.client_id,
      opts?.recipients ?? [],
    );
    if (recipients.length === 0) {
      return {
        success: false,
        recipients: [],
        error: t(
          'salesOrders.errors.noRecipientEmail',
          'No recipient email on file for this client.',
        ),
      };
    }

    let pdfBuffer: Buffer;
    try {
      pdfBuffer = await fileSalesOrderPdf(tenant, soId, 'sales-order', user.user_id);
    } catch (error) {
      console.error('[salesOrderDocument] Could not prepare the filed confirmation for email:', error);
      return {
        success: false,
        recipients,
        error: t(
          'salesOrders.errors.emailPdfFilingFailed',
          'The order confirmation PDF could not be filed or verified. No email was sent. Please try again.',
        ),
      };
    }

    const soNumber = so.so_number ?? soId;
    const tenantRow = await knex('tenants').select('client_name').where({ tenant }).first();
    const content = buildSalesOrderConfirmationEmailContent({
      soNumber,
      clientName,
      companyName: tenantRow?.client_name ?? null,
      message: opts?.message ?? null,
    });

    const result = await TenantEmailService.getInstance(tenant).sendEmail({
      mailClass: 'sales',
      tenantId: tenant,
      to: recipients,
      subject: content.subject,
      html: content.html,
      text: content.text,
      attachments: [
        { filename: content.attachmentFilename, content: pdfBuffer, contentType: 'application/pdf' },
      ],
      entityType: 'sales_order',
      entityId: soId,
      userId: user.user_id,
    });

    if (result.success) {
      // Sent, so the filed confirmation may now be shown in the client portal.
      await publishGeneratedDocumentsToClient(tenant, 'sales_order', soId).catch(() => undefined);
    }

    return {
      success: result.success,
      recipients,
      messageId: result.messageId,
      error: result.success
        ? undefined
        : result.error ?? t('salesOrders.errors.emailSendFailed', 'Email failed to send.'),
    };
  },
);
