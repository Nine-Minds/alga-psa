import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { AMP_LIMITS, AMP_TABLE_COLUMNS, type AmpPackageRows } from '@alga-psa/migration-spec';
import { invoicePdfExportRenderer, type InvoicePdfExportResult } from '@alga-psa/shared/lib/invoicePdfExport';
import { IMPORTED_AUDIT_OPERATION } from './auditEntryPolicy';
import { appendRow, workspaceId, type WorkspaceExportSignals } from './workspaceExport';
import type { exportWorkspaceFiles } from './workspaceFiles';

/**
 * A PDF for every finalized invoice and credit note of an export with files: the stored one unchanged, or, where
 * there is none, one rendered for the export and named and stated as such. It is never taken for the original.
 */

const HOUR = 60 * 60 * 1000;
/** `finalized_at` often holds a bare date, in the zone of whoever finalized: this long after it, that day is over everywhere. */
const FINALIZING_DAY_ENDS_AFTER = 36 * HOUR;

export interface StoredInvoicePdf {
  documentId: string; documentName: string; fileId: string;
  clientVisible: boolean;
  /** Written by the billing renderer, whatever the document is called today. */
  generated: boolean;
  filedAt: Date; createdAt: Date;
}

export interface FinalizedInvoice {
  invoiceId: string; invoiceNumber: string;
  finalizedAt: Date | null;
  /** The latest `invoice_finalized` entry of the audit log. Invoices finalized before October 2026 have none. */
  auditedAt: Date | null;
  copies: StoredInvoicePdf[];
}

/**
 * The stored PDF an export may present as the invoice's own. A copy the client can see is what the client got, so it
 * always counts. A copy only the MSP sees may show the draft: it counts only when it was made after the finalizing.
 */
export function storedInvoicePdf(invoice: FinalizedInvoice): StoredInvoicePdf | undefined {
  const name = `Invoice_${invoice.invoiceNumber}.pdf`;
  const issuedAfter = invoice.auditedAt?.getTime() ?? (invoice.finalizedAt ? invoice.finalizedAt.getTime() + FINALIZING_DAY_ENDS_AFTER : Infinity);
  const rank = (copy: StoredInvoicePdf) => [Number(copy.clientVisible), Number(copy.documentName === name), copy.filedAt.getTime(), copy.createdAt.getTime()];
  return invoice.copies
    .filter(copy => (copy.generated || copy.documentName === name) && (copy.clientVisible || copy.createdAt.getTime() > issuedAfter))
    .sort((left, right) => {
      const [first, second] = [rank(left), rank(right)], decisive = first.findIndex((value, index) => value !== second[index]);
      return decisive < 0 ? 0 : second[decisive] - first[decisive];
    })[0];
}

const finalizedInvoices = (db: Knex, tenant: string) => tenantDb(db, tenant).table('invoices')
  .where(state => state.whereNotNull('finalized_at').orWhereRaw(`lower(coalesce(status, 'draft')) <> 'draft'`));

/** Every finalized invoice and credit note, each with the PDFs filed with it. */
export async function loadFinalizedInvoices(db: Knex, tenant: string): Promise<FinalizedInvoice[]> {
  const own = tenantDb(db, tenant);
  const invoices = await finalizedInvoices(db, tenant).select('invoice_id', 'invoice_number', 'finalized_at').orderBy('invoice_id');
  if (!invoices.length) return [];

  const copies = own.table('document_associations as da').where({ 'da.entity_type': 'invoice', 'f.is_deleted': false })
    .where(type => type.where('d.mime_type', 'application/pdf').orWhere('f.mime_type', 'application/pdf'))
    .select('da.entity_id', 'da.created_at as filed_at', 'd.document_id', 'd.document_name', 'd.is_client_visible', 'd.source_template_id', 'f.file_id', 'f.created_at');
  own.tenantJoin(copies, 'documents as d', 'da.document_id', 'd.document_id');
  own.tenantJoin(copies, 'external_files as f', 'd.file_id', 'f.file_id');
  const byInvoice = new Map<string, StoredInvoicePdf[]>();
  for (const row of await copies) {
    const list = byInvoice.get(String(row.entity_id)) ?? [];
    list.push({ documentId: String(row.document_id), documentName: String(row.document_name), fileId: String(row.file_id), clientVisible: row.is_client_visible === true,
      generated: row.source_template_id != null, filedAt: new Date(row.filed_at), createdAt: new Date(row.created_at) });
    byInvoice.set(String(row.entity_id), list);
  }

  const audited = new Map<string, Date>();
  const note = (id: unknown, at: unknown) => {
    const time = new Date(at as string);
    if (id && !Number.isNaN(time.getTime()) && !(audited.get(String(id))! >= time)) audited.set(String(id), time);
  };
  for (const row of await own.table('audit_logs').where({ table_name: 'invoices', operation: 'invoice_finalized' })
    .groupBy('record_id').select('record_id').max('timestamp as at')) note(row.record_id, row.at);
  // What an import brought of another workspace's log keeps its own time and names the invoice here.
  for (const row of await own.table('audit_logs').where({ operation: IMPORTED_AUDIT_OPERATION })
    .whereRaw(`details #>> '{amp_record,operation}' = 'invoice_finalized'`)
    .select(db.raw(`details #>> '{amp_references,record,id}' AS record_id`), db.raw(`details #>> '{amp_record,occurred_at}' AS at`))) note(row.record_id, row.at);

  return invoices.map(row => ({
    invoiceId: String(row.invoice_id), invoiceNumber: String(row.invoice_number ?? ''),
    finalizedAt: row.finalized_at ? new Date(row.finalized_at) : null,
    auditedAt: audited.get(String(row.invoice_id)) ?? null,
    copies: byInvoice.get(String(row.invoice_id)) ?? [],
  }));
}

/** How many PDFs an export with files would have to make. */
export const countInvoicePdfsToRender = async (db: Knex, tenant: string): Promise<number> =>
  (await loadFinalizedInvoices(db, tenant)).filter(invoice => !storedInvoicePdf(invoice)).length;

export interface InvoicePdf {
  origin: 'stored' | 'rendered_for_export' | 'none';
  /** The `attachments` row that holds the bytes. */
  attachmentId?: string;
  renderedAt?: string;
}

export interface InvoicePdfPlan {
  /** By the package id of the invoice; a draft is not in it. */
  pdfs: Map<string, InvoicePdf>;
  toRender: Array<{ invoiceId: string; invoiceNumber: string }>;
}

/** Decide from the snapshot, once the files are staged: a stored PDF counts only when its bytes and its document travel. */
export async function planInvoicePdfs(trx: Knex.Transaction, tenant: string, rows: AmpPackageRows): Promise<InvoicePdfPlan> {
  const ids = (records: ReadonlyArray<{ package_record_id: string }> | undefined) => new Set((records ?? []).map(row => row.package_record_id));
  const invoices = ids(rows.invoices), documents = ids(rows.documents), attachments = ids(rows.attachments);
  const plan: InvoicePdfPlan = { pdfs: new Map(), toRender: [] };
  if (!invoices.size) return plan;
  for (const invoice of await loadFinalizedInvoices(trx, tenant)) {
    const id = workspaceId('invoices', invoice.invoiceId);
    if (!invoices.has(id)) continue;
    const stored = storedInvoicePdf({ ...invoice, copies: invoice.copies.filter(copy =>
      documents.has(workspaceId('documents', copy.documentId)) && attachments.has(`file-content:${copy.fileId}`)) });
    if (stored) plan.pdfs.set(id, { origin: 'stored', attachmentId: `file-content:${stored.fileId}` });
    else plan.toRender.push({ invoiceId: invoice.invoiceId, invoiceNumber: invoice.invoiceNumber });
  }
  return plan;
}

/** Who a render is done for. */
export interface InvoicePdfRenderContext {
  userId: string;
  exportJobId: string;
  attempt: number;
  /** The largest file this installation stores; an export must not outgrow it because of what it renders. */
  maxArtifactBytes: number;
}

const BATCH = 10;
/** So many failures in a row are the renderer's, not the invoices'. */
const MAX_CONSECUTIVE_FAILURES = 10;
/** Entries of a bundle besides one per record type and one per file. */
const FIXED_BUNDLE_ENTRIES = 5;

/** `TENANT_EXPORT_PDF_MINUTES`: how long one export may spend on rendering. */
export function exportPdfMinutes(value = process.env.TENANT_EXPORT_PDF_MINUTES): number {
  const asked = Number(value || NaN);
  return Number.isFinite(asked) && asked >= 0 ? asked : 60;
}

/** Room the records take in the package, generously: a database file holds more than the text in it. */
function recordBytes(rows: AmpPackageRows): number {
  let total = 0;
  for (const list of Object.values(rows) as Array<readonly unknown[] | undefined>) {
    if (!list?.length) continue;
    const step = Math.max(1, Math.floor(list.length / 50));
    let sampled = 0, bytes = 0;
    for (let index = 0; index < list.length; index += step) {
      bytes += Buffer.byteLength(JSON.stringify(list[index]));
      sampled += 1;
    }
    total += (bytes / sampled) * list.length;
  }
  return total * 1.5;
}

const missingDetail = 'This finalized invoice or credit note has no PDF in this export: none was stored, and none could be made. Its record travels.';

/**
 * Render what the plan lacks, outside the snapshot, and add it to `rows`. Whatever cannot be rendered is stated and
 * never ends the export: a failure, the time limit, or a package that has no room for more.
 */
export async function renderInvoicePdfs(input: {
  db: Knex; tenant: string; plan: InvoicePdfPlan; rows: AmpPackageRows;
  files: Pick<Awaited<ReturnType<typeof exportWorkspaceFiles>>, 'directory' | 'stageLocalFile'>;
  /** Bytes of the records kept on disk instead of in `rows`. */
  streamedBytes?: number;
  context: InvoicePdfRenderContext; signals?: WorkspaceExportSignals;
}): Promise<Map<string, InvoicePdf>> {
  const { db, tenant, plan, rows, files, context, signals } = input;
  const { pdfs, toRender } = plan, total = toRender.length;
  const renderer = invoicePdfExportRenderer();
  if (!total) return pdfs;

  const deadline = Date.now() + exportPdfMinutes() * 60_000;
  const ceiling = Math.min(AMP_LIMITS.packageBytes, context.maxArtifactBytes) - recordBytes(rows) - (input.streamedBytes ?? 0) * 1.5;
  let entries = Object.keys(AMP_TABLE_COLUMNS).length + FIXED_BUNDLE_ENTRIES + (rows.attachments?.length ?? 0);
  let failures = 0, rendered = 0, full = false;
  for (let offset = 0; renderer && offset < total; offset += BATCH) {
    await signals?.assertNotCancelled?.();
    await signals?.onProgress?.({ entity: 'invoices', pdfs: { done: offset, total } });
    if (full || failures >= MAX_CONSECUTIVE_FAILURES || Date.now() >= deadline) break;
    const batch = toRender.slice(offset, offset + BATCH), invoiceIds = batch.map(invoice => invoice.invoiceId);
    let results: InvoicePdfExportResult[] = [];
    try {
      results = await renderer.render({ tenant, userId: context.userId, exportJobId: context.exportJobId, attempt: context.attempt, invoiceIds, directory: files.directory, signal: signals?.abortSignal });
    } catch (error) {
      signals?.abortSignal?.throwIfAborted();
      console.warn('[tenant-export] a batch of invoice PDFs could not be rendered', error);
    }
    // An invoice reopened since the snapshot was rendered as the draft it is now.
    const finalized = new Set(await finalizedInvoices(db, tenant).whereIn('invoice_id', invoiceIds).pluck('invoice_id'));
    const renderedAt = new Date().toISOString();
    for (const { invoiceId, invoiceNumber } of batch) {
      const result = results.find(item => item.invoiceId === invoiceId);
      if (!result || 'error' in result || result.size === 0) { failures += 1; continue; }
      failures = 0;
      if (!finalized.has(invoiceId) || full) continue;
      const content = entries < AMP_LIMITS.zipEntries ? await files.stageLocalFile(result.path, ceiling) : null;
      if (!content) { full = true; continue; }
      const attachmentId = `invoice-pdf-rendered:${invoiceId}`;
      appendRow(rows, 'attachments', {
        package_record_id: attachmentId, entity_type: 'invoices', entity_package_record_id: workspaceId('invoices', invoiceId), ...content,
        file_name: `Invoice_${invoiceNumber.replace(/[\\/\x00-\x1f]/g, '-')}_rendered-for-export_${renderedAt.slice(0, 10)}.pdf`, media_type: 'application/pdf',
      });
      pdfs.set(workspaceId('invoices', invoiceId), { origin: 'rendered_for_export', attachmentId, renderedAt });
      entries += 1;
      rendered += 1;
    }
  }
  await signals?.assertNotCancelled?.();
  await signals?.onProgress?.({ entity: 'invoices', pdfs: { done: total, total } });

  if (rendered) {
    const renderedAt = [...pdfs.values()].reduce((last, pdf) => pdf.renderedAt && pdf.renderedAt > last ? pdf.renderedAt : last, '');
    const packageRecordId = 'invoice-pdfs-rendered', reason = 'deferred';
    const detail = `${rendered} finalized invoice(s) and credit note(s) had no stored PDF. The one in this export was made on ${renderedAt.slice(0, 10)} for the export and may differ from what the client received; its file name says so.`;
    appendRow(rows, 'exclusions', { package_record_id: packageRecordId, reason, detail });
    signals?.onExclusion?.({ packageRecordId, reason, detail, code: 'INVOICE_PDFS_RENDERED', entity: 'invoices', count: rendered, fields: renderedAt });
  }
  for (const { invoiceId, invoiceNumber } of toRender) {
    const id = workspaceId('invoices', invoiceId);
    if (pdfs.has(id)) continue;
    pdfs.set(id, { origin: 'none' });
    const packageRecordId = `invoice-pdf-missing:${invoiceId}`, reason = 'attachment_unreadable';
    appendRow(rows, 'exclusions', { package_record_id: packageRecordId, reason, detail: missingDetail, entity_type: 'invoices', entity_package_record_id: id });
    signals?.onExclusion?.({ packageRecordId, reason, detail: missingDetail, code: 'INVOICE_PDF_MISSING', entity: 'invoices', names: [invoiceNumber] });
  }
  return pdfs;
}
