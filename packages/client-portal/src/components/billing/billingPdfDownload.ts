'use client';

import type { DownloadPdfResult } from '../../actions/client-portal-actions/client-billing';

/** Download the PDF bytes returned by the portal action without a second storage read. */
// LEVERAGE: pattern pdf-blob-download — the Blob/anchor/revoke dance is written
// out by hand at ~6 MSP call sites too (DraftsTab, FinalizedTab, QuotesTab,
// QuoteForm, QuoteDetail). A shared @alga-psa/ui download helper would retire
// all of them.
export function triggerBillingPdfDownload(result: DownloadPdfResult): boolean {
  if (result.pdfData) {
    const blob = new Blob([new Uint8Array(result.pdfData)], { type: 'application/pdf' });
    const blobUrl = window.URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = blobUrl;
    link.setAttribute('download', result.fileName ?? `${result.invoiceNumber ?? 'invoice'}.pdf`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    window.URL.revokeObjectURL(blobUrl);
    return true;
  }

  return false;
}
