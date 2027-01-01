import { globalSlot } from '@alga-psa/core/globalSlot';

export interface InvoicePdfExportRequest {
  tenant: string;
  userId: string;
  exportJobId: string;
  /** Which run of the export asks; a renderer in another process checks that it is still the live one. */
  attempt: number;
  invoiceIds: readonly string[];
  /** Private directory of the export. The rendered files are written into it. */
  directory: string;
  signal?: AbortSignal;
}

export type InvoicePdfExportResult =
  | { invoiceId: string; path: string; size: number; sha256: string }
  | { invoiceId: string; error: string };

/**
 * Renders invoices without a confirmed stored PDF, for a workspace export. Billing owns
 * the rendering and registers itself here when a host loads it, so the export
 * never imports it. One result per invoice; an invoice that cannot be rendered
 * is a result too. Only an aborted signal rejects.
 */
export interface InvoicePdfExportRenderer {
  render(request: InvoicePdfExportRequest): Promise<InvoicePdfExportResult[]>;
}

const slot = globalSlot('alga.shared.invoicePdfExport', () => ({} as { renderer?: InvoicePdfExportRenderer }));

/** Idempotent; the last registration wins. */
export function registerInvoicePdfExportRenderer(renderer: InvoicePdfExportRenderer): void {
  slot().renderer = renderer;
}

export function invoicePdfExportRenderer(): InvoicePdfExportRenderer | undefined {
  return slot().renderer;
}
