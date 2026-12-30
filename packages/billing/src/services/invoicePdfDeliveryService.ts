/**
 * Delivery of invoice PDF bytes to a downloader — MSP-side or client-portal.
 *
 * The portal checks for an issued copy first. Its fallback renders for the
 * client without accessing the staff filing and delivery path.
 */
import { createPDFGenerationService, readGeneratedPdfForDelivery, GeneratedPdfIntegrityError } from './pdfGenerationService';
import type { MarketplaceInvoiceEvidenceActorBridge } from './enterpriseMarketplaceBridge';
import { isClientUserType } from '@alga-psa/types';

/**
 * The stage a delivery attempt was in when it failed. Callers use this to log
 * something an operator can act on, and to decide what to tell the user: a
 * `render` failure is the download failing, a `store` failure is not.
 */
export type InvoicePdfDeliveryStage = 'render' | 'store';

export class InvoicePdfDeliveryError extends Error {
  constructor(
    public readonly stage: InvoicePdfDeliveryStage,
    public readonly cause: unknown
  ) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = 'InvoicePdfDeliveryError';
  }
}

export interface InvoicePdfDeliveryOptions {
  tenant: string;
  invoiceId: string;
  invoiceNumber: string;
  userId: string;
  actor?: MarketplaceInvoiceEvidenceActorBridge;
  includeLicenceBreakdownAppendix?: boolean;
  templateId?: string;
  /** Prefix for this caller's log lines, e.g. '[downloadInvoicePDF]'. */
  logLabel?: string;
}

/**
 * Bytes of the invoice's filed PDF: reuses the document already on file — unless a
 * different template was asked for — and refreshes it while the invoice has not been
 * issued yet. Falls back to a plain render if the document store is unavailable: a
 * download must not depend on filing succeeding. Default storage is a local
 * `cwd/tmp/storage` directory, which is ephemeral or read-only in a container, so
 * this fallback is the normal path on plenty of deployments rather than a rare one.
 *
 * Throws InvoicePdfDeliveryError with stage 'render' when even the unfiled render
 * fails — on CE that is almost always a missing chromium binary, so the underlying
 * error is logged verbatim rather than summarised.
 */
export async function getStoredInvoicePdf(options: InvoicePdfDeliveryOptions): Promise<Buffer> {
  const label = options.logLabel ?? '[getStoredInvoicePdf]';
  const pdfGenerationService = createPDFGenerationService(options.tenant);
  const renderOptions = {
    invoiceId: options.invoiceId,
    userId: options.userId,
    templateId: options.templateId,
    actor: options.actor,
    includeLicenceBreakdownAppendix: options.includeLicenceBreakdownAppendix,
  };

  if (isClientUserType(options.actor?.user_type)) {
    try {
      return await pdfGenerationService.generatePDF(renderOptions);
    } catch (error) {
      throw new InvoicePdfDeliveryError('render', error);
    }
  }

  try {
    const stored = await pdfGenerationService.generateAndStore({
      invoiceId: options.invoiceId,
      invoiceNumber: options.invoiceNumber,
      templateId: options.templateId,
      userId: options.userId,
      ...(options.actor ? { actor: options.actor } : {}),
      ...(options.includeLicenceBreakdownAppendix !== undefined
        ? { includeLicenceBreakdownAppendix: options.includeLicenceBreakdownAppendix }
        : {}),
    });

    return await readGeneratedPdfForDelivery(stored);
  } catch (storeError) {
    if (storeError instanceof GeneratedPdfIntegrityError) throw storeError;
    console.error(
      `${label} Filing the invoice PDF failed, falling back to an unfiled render ` +
        `(tenant=${options.tenant} invoice=${options.invoiceId} stage=store):`,
      storeError
    );

    try {
      return await pdfGenerationService.generatePDF(renderOptions);
    } catch (renderError) {
      // The render is the last resort; if it fails there are no bytes to hand
      // back. Log both errors — the filing failure is often the more diagnostic
      // one, and a browser-launch failure here is the CE no-chromium symptom.
      console.error(
        `${label} Rendering the invoice PDF failed (tenant=${options.tenant} ` +
          `invoice=${options.invoiceId} stage=render):`,
        renderError
      );
      throw new InvoicePdfDeliveryError('render', renderError);
    }
  }
}
