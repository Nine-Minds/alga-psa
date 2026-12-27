import { createHash, randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Knex } from 'knex';
import type { LocalStorageProvider } from '@alga-psa/storage/providers/LocalStorageProvider';
import { registerInvoicePdfExportRenderer, type InvoicePdfExportRequest } from '@alga-psa/shared/lib/invoicePdfExport';

/** The invoices of the fixture by what an export has to do about their PDF. */
export const INVOICE_PDF_NUMBERS = {
  emailed: 'INV-1', downloadedAfterFinalizing: 'INV-2', neverRendered: 'INV-3', creditNote: 'CN-4', draft: 'INV-5', failing: 'INV-6', draftCopySameDay: 'INV-7', draftCopyNoAudit: 'INV-8',
} as const;
export type InvoicePdfCase = keyof typeof INVOICE_PDF_NUMBERS;

/**
 * One invoice per case. The day of finalizing is 5 October, stored as a bare date as the product does; the audit log
 * has the moment, except for `draftCopyNoAudit`, which was finalized before the log recorded it.
 */
export async function seedInvoicePdfs(db: Knex, storage: LocalStorageProvider, { tenant, user }: { tenant: string; user: string }) {
  const put = (table: string, row: Record<string, unknown>) => db(table).insert({ ...row, tenant });
  const client = randomUUID();
  await put('clients', { client_id: client, client_name: 'Harbor Dental', default_currency_code: 'USD' });
  const id = Object.fromEntries(Object.keys(INVOICE_PDF_NUMBERS).map(name => [name, randomUUID()])) as Record<InvoicePdfCase, string>;
  for (const [name, number] of Object.entries(INVOICE_PDF_NUMBERS)) {
    const total = name === 'creditNote' ? -5000 : 10000;
    await put('invoices', { invoice_id: id[name as InvoicePdfCase], invoice_number: number, client_id: client, invoice_date: '2026-10-05', due_date: '2026-11-05', subtotal: total, tax: 0, total_amount: total,
      currency_code: 'USD', ...(name === 'draft' ? { status: 'draft' } : { status: 'sent', finalized_at: '2026-10-05' }) });
    if (!['draft', 'draftCopyNoAudit'].includes(name)) await put('audit_logs', { audit_id: randomUUID(), timestamp: '2026-10-05T15:00:00Z', table_name: 'invoices', operation: 'invoice_finalized',
      record_id: id[name as InvoicePdfCase], user_id: user, changed_data: JSON.stringify({ status: 'sent' }), details: JSON.stringify({ invoiceNumber: number }) });
  }

  /** A PDF as `generateAndStore` files it. */
  const file = async (name: InvoicePdfCase, createdAt: string, clientVisible: boolean) => {
    const bytes = Buffer.from(`%PDF-1.7 ${name} as it was at ${createdAt}`), fileId = randomUUID(), documentId = randomUUID(), path = `${tenant}/${fileId}.pdf`;
    await storage.upload(bytes, path, { mime_type: 'application/pdf' });
    await put('external_files', { file_id: fileId, file_name: `${fileId}.pdf`, original_name: `${INVOICE_PDF_NUMBERS[name]}.pdf`, mime_type: 'application/pdf', file_size: bytes.length, storage_path: path, uploaded_by_id: user, created_at: createdAt });
    await put('documents', { document_id: documentId, document_name: `Invoice_${INVOICE_PDF_NUMBERS[name]}.pdf`, user_id: user, created_by: user, file_id: fileId, mime_type: 'application/pdf', is_client_visible: clientVisible, source_template_id: 'standard-default' });
    await put('document_associations', { association_id: randomUUID(), document_id: documentId, entity_type: 'invoice', entity_id: id[name], created_at: createdAt });
    return { bytes, fileId };
  };
  const stored = {
    emailed: await file('emailed', '2026-10-05T15:01:00Z', true),
    downloadedAfterFinalizing: await file('downloadedAfterFinalizing', '2026-10-05T15:02:00Z', false),
    draft: await file('draft', '2026-10-05T09:00:00Z', false),
    draftCopySameDay: await file('draftCopySameDay', '2026-10-05T09:00:00Z', false),
    draftCopyNoAudit: await file('draftCopyNoAudit', '2026-10-05T09:00:00Z', false),
  };
  return { client, id, stored };
}

/** Stands in for the browser: writes a small PDF per invoice, except for the ones told to fail. */
export function registerFakeInvoicePdfRenderer(failing: ReadonlySet<string> = new Set()): { requests: InvoicePdfExportRequest[] } {
  const requests: InvoicePdfExportRequest[] = [];
  registerInvoicePdfExportRenderer({
    async render(request) {
      requests.push(request);
      return Promise.all(request.invoiceIds.map(async invoiceId => {
        if (failing.has(invoiceId)) return { invoiceId, error: 'The page did not load' };
        const bytes = Buffer.from(`%PDF-1.7 rendered ${invoiceId}`), path = join(request.directory, `invoice-pdf-${invoiceId}.pdf`);
        await writeFile(path, bytes, { flag: 'wx' });
        return { invoiceId, path, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
      }));
    },
  });
  return { requests };
}
