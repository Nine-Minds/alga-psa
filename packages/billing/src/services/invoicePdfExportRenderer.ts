import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { runWithTenant } from '@alga-psa/db';
import {
  registerInvoicePdfExportRenderer,
  type InvoicePdfExportRenderer,
  type InvoicePdfExportResult,
} from '@alga-psa/shared/lib/invoicePdfExport';
import { createPDFGenerationService } from './pdfGenerationService';

/** A page that does not finish by then costs its own invoice, not the export. */
const RENDER_TIMEOUT_MS = 90_000;

/** `TENANT_EXPORT_PDF_CONCURRENCY`: how many PDFs all exports of this process render at once, 1 to 4. */
export function exportPdfConcurrency(value = process.env.TENANT_EXPORT_PDF_CONCURRENCY): number {
  const asked = Number.parseInt(value ?? '', 10);
  return Number.isFinite(asked) ? Math.min(4, Math.max(1, asked)) : 2;
}

let rendering = 0;
const waiting: Array<() => void> = [];

async function inTurn<T>(work: () => Promise<T>): Promise<T> {
  while (rendering >= exportPdfConcurrency()) await new Promise<void>(resolve => waiting.push(resolve));
  rendering += 1;
  try {
    return await work();
  } finally {
    rendering -= 1;
    waiting.shift()?.();
  }
}

/** Settles with the work, or rejects at the time limit or when the export ends. */
async function bounded<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  let stop: (() => void) | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`The PDF was not ready after ${RENDER_TIMEOUT_MS / 1000} seconds`)), RENDER_TIMEOUT_MS);
      stop = () => reject(signal!.reason);
      signal?.addEventListener('abort', stop, { once: true });
    })]);
  } finally {
    clearTimeout(timer);
    if (stop) signal?.removeEventListener('abort', stop);
  }
}

/**
 * Renders in this process. `generatePDF` only renders: it files no document,
 * replaces no issued copy and announces nothing.
 */
export const directInvoicePdfExportRenderer: InvoicePdfExportRenderer = {
  render: ({ tenant, userId, invoiceIds, directory, signal }) => Promise.all(invoiceIds.map(invoiceId => inTurn(async (): Promise<InvoicePdfExportResult> => {
    signal?.throwIfAborted();
    try {
      const pdf = await bounded(runWithTenant(tenant, () => createPDFGenerationService(tenant).generatePDF({ invoiceId, userId })), signal);
      const path = join(directory, `invoice-pdf-${invoiceId}.pdf`);
      await writeFile(path, pdf, { flag: 'wx', mode: 0o600 });
      return { invoiceId, path, size: pdf.length, sha256: createHash('sha256').update(pdf).digest('hex') };
    } catch (error) {
      signal?.throwIfAborted();
      console.warn('[tenant-export] could not render the PDF of invoice %s', invoiceId, error);
      return { invoiceId, error: error instanceof Error ? error.message : String(error) };
    }
  }))),
};

registerInvoicePdfExportRenderer(directInvoicePdfExportRenderer);
