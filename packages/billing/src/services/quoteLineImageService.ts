/**
 * Reads the pictures of quote lines for the PDF, the portal, the public link and the quote editor.
 * The bytes are embedded by the server: no document id or file id has to reach a client, and the
 * product document stays internal. A picture that cannot be read is logged and left out.
 */
import type { Knex } from 'knex';
import type { IQuoteItem, QuoteViewModel, TemplateAst } from '@alga-psa/types';
import logger from '@alga-psa/core/logger';
import { runWithTenant, tenantDb } from '@alga-psa/db';
import { StorageProviderFactory, toSmallJpeg } from '@alga-psa/storage';
import { pendingQuoteImageDocumentIds } from '@alga-psa/shared/lib/quotes/quoteLineImages';

type QuoteLine = Pick<IQuoteItem, 'quote_item_id' | 'image_document_id' | 'image_file_id'>;

const PARALLEL_READS = 8;

/** The file each line shows: the stored one or, until it is stored, its document's current preview. */
export async function resolveQuoteLineImageFiles(
  conn: Knex | Knex.Transaction,
  tenant: string,
  items: readonly QuoteLine[],
): Promise<Map<string, string>> {
  const pending = [...new Set(items.flatMap((item) =>
    !item.image_file_id && item.image_document_id ? [item.image_document_id] : []))];
  const previews = new Map<string, string | null>(pending.length === 0 ? [] : (await tenantDb(conn, tenant)
    .table('documents')
    .whereIn('document_id', pending)
    .select('document_id', 'preview_file_id'))
    .map((row: { document_id: string; preview_file_id: string | null }) => [row.document_id, row.preview_file_id]));

  return new Map(items.flatMap((item): Array<[string, string]> => {
    const fileId = item.image_file_id ?? previews.get(item.image_document_id ?? '');
    return fileId ? [[item.quote_item_id, fileId]] : [];
  }));
}

/** Data URIs for `files` (any key to file id). Each file is read once, however many lines share it. */
export async function embedQuoteImages(
  conn: Knex | Knex.Transaction,
  tenant: string,
  files: ReadonlyMap<string, string>,
  size: 'small' | 'preview',
): Promise<Record<string, string>> {
  const fileIds = [...new Set(files.values())];
  if (fileIds.length === 0) return {};

  const rows: Array<{ file_id: string; storage_path: string }> = await tenantDb(conn, tenant)
    .table('external_files')
    .where({ is_deleted: false })
    .whereIn('file_id', fileIds)
    .select('file_id', 'storage_path');
  const paths = new Map(rows.map((row) => [row.file_id, row.storage_path]));
  const embedded = new Map<string, string>();
  const provider = rows.length > 0 ? await StorageProviderFactory.createProvider() : null;

  const queue = [...fileIds];
  const readNext = async (): Promise<void> => {
    for (let fileId = queue.shift(); fileId; fileId = queue.shift()) {
      try {
        const path = paths.get(fileId);
        if (!path || !provider) throw new Error('file not found');
        const stored = await provider.download(path);
        const jpeg = size === 'small' ? await toSmallJpeg(stored) : stored;
        embedded.set(fileId, `data:image/jpeg;base64,${jpeg.toString('base64')}`);
      } catch (error) {
        logger.warn('[embedQuoteImages] Quote picture left out', {
          tenant, fileId, reason: error instanceof Error ? error.message : String(error),
        });
      }
    }
  };
  await Promise.all(Array.from({ length: PARALLEL_READS }, readNext));

  return Object.fromEntries([...files].flatMap(([key, fileId]) => {
    const dataUri = embedded.get(fileId);
    return dataUri ? [[key, dataUri]] : [];
  }));
}

/** Small copies for a screen, keyed by quote_item_id. */
export async function loadQuoteLineThumbnails(
  conn: Knex | Knex.Transaction,
  tenant: string,
  items: readonly QuoteLine[],
): Promise<Record<string, string>> {
  return embedQuoteImages(conn, tenant, await resolveQuoteLineImageFiles(conn, tenant, items), 'small');
}

/** Fills `image_url` when the layout shows it; other layouts read no file at all. */
export async function attachQuoteLineImages(
  conn: Knex | Knex.Transaction,
  tenant: string,
  viewModel: QuoteViewModel,
  templateAst: TemplateAst,
): Promise<void> {
  if (!JSON.stringify(templateAst).includes('image_url')) return;
  const items: QuoteLine[] = await tenantDb(conn, tenant).table('quote_items')
    .where({ quote_id: viewModel.quote_id })
    .where((query) => query.whereNotNull('image_file_id').orWhereNotNull('image_document_id'))
    .select('quote_item_id', 'image_document_id', 'image_file_id');
  const images = await embedQuoteImages(
    conn, tenant, await resolveQuoteLineImageFiles(conn, tenant, items), 'preview');
  // Every other collection of the view model (by cadence, location, phase, kind) holds these same objects.
  for (const item of viewModel.line_items) {
    item.image_url = images[item.quote_item_id] ?? null;
  }
}

/**
 * Previews are made in the background. Before a quote is sent, make the ones its pictures still wait
 * for, once. A failure is logged here; the send then leaves that picture out and records it.
 */
export async function generatePendingQuoteImagePreviews(
  conn: Knex | Knex.Transaction,
  tenant: string,
  quoteId: string,
): Promise<void> {
  const documentIds = await pendingQuoteImageDocumentIds(conn, tenant, quoteId);
  if (documentIds.length === 0) return;
  const ready = await tenantDb(conn, tenant).table('documents')
    .whereIn('document_id', documentIds)
    .whereNotNull('preview_file_id')
    .pluck('document_id') as string[];
  const { generatePreviewsForDocument } = await import('@alga-psa/documents/lib/documentPreviewGenerator');
  for (const documentId of documentIds.filter((id) => !ready.includes(id))) {
    try {
      await runWithTenant(tenant, () => generatePreviewsForDocument(documentId));
    } catch (error) {
      logger.warn('[generatePendingQuoteImagePreviews] No preview for a quote picture', {
        tenant, quoteId, documentId, error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
