/**
 * The picture of a quote line (`quote_items.image_document_id` / `image_file_id`).
 *
 * `image_file_id` is the stored JPEG preview the quote shows. Previews are never overwritten, so
 * keeping the file id keeps the picture, whatever later happens to the document or the product.
 * Taking a picture marks the file as kept (`external_files.metadata.kept_for_quotes`), and
 * StorageService.deleteFile leaves a kept file alone. Both lock the file row, so a line can never be
 * given a file that is being deleted. Billing clears the mark after the last line (quoteImageFiles.ts).
 *
 * A picture whose preview is not ready yet has only `image_document_id`. The draft shows the
 * document's current preview; sending or accepting the quote stores it, or drops the picture.
 *
 * Shared by the billing quote model and its copy in the workflow worker.
 */
import type { Knex } from 'knex';
import logger from '@alga-psa/core/logger';
import { runWithTenant, tenantDb, withTransaction } from '@alga-psa/db';
import { findProductImageDocumentId } from '../productDocuments';

export interface QuoteLineImage {
  image_document_id: string | null;
  image_file_id: string | null;
  /** The user chose "No image"; a line whose product simply has no picture is not hidden. */
  image_hidden?: boolean | null;
}

/** Where a new or changed line takes its picture from. */
export type QuoteLineImageSource =
  | { productId: string }
  /** Another line, when a quote is copied. */
  | { copyOf: QuoteLineImage }
  | 'none'
  /** No picture because the user asked for none. */
  | 'hidden';

/** What a caller may ask for; the ids themselves are never accepted from a caller. */
export type QuoteLineImageChoice = 'none' | 'product';

export const QUOTE_IMAGES_LEFT_OUT_ACTIVITY = 'images_left_out';

const NO_IMAGE: QuoteLineImage = { image_document_id: null, image_file_id: null, image_hidden: false };

export const quoteLineImageOf = (line: Partial<QuoteLineImage>): QuoteLineImage => ({
  image_document_id: line.image_document_id ?? null,
  image_file_id: line.image_file_id ?? null,
  image_hidden: line.image_hidden ?? false,
});

/**
 * What a quote copies from a template line: its picture, or the choice to show none. A line with
 * neither copies nothing, so the new line takes the product's current picture.
 */
export const templateLineImageOf = (line: Partial<QuoteLineImage>): QuoteLineImage | undefined =>
  line.image_hidden || line.image_document_id || line.image_file_id ? quoteLineImageOf(line) : undefined;

/** Marks the file as kept, in the transaction that writes the line. Null when it is no longer stored. */
async function keepStoredFile(
  trx: Knex.Transaction,
  tenant: string,
  fileId: string | null | undefined,
): Promise<string | null> {
  if (!fileId) return null;
  const kept = await tenantDb(trx, tenant).table('external_files')
    .where({ file_id: fileId, is_deleted: false })
    .update({ metadata: trx.raw(`coalesce(metadata, '{}'::jsonb) || '{"kept_for_quotes": true}'::jsonb`) });
  return kept > 0 ? fileId : null;
}

async function keepCurrentPreview(trx: Knex.Transaction, tenant: string, documentId: string): Promise<string | null> {
  const document = await tenantDb(trx, tenant).table('documents')
    .where({ document_id: documentId })
    .first('preview_file_id');
  return keepStoredFile(trx, tenant, document?.preview_file_id);
}

export async function resolveQuoteLineImage(
  trx: Knex.Transaction,
  tenant: string,
  source: QuoteLineImageSource,
): Promise<QuoteLineImage> {
  if (source === 'none') return NO_IMAGE;
  if (source === 'hidden') return { ...NO_IMAGE, image_hidden: true };
  if ('copyOf' in source) {
    const { image_file_id: fileId } = source.copyOf;
    return !fileId || await keepStoredFile(trx, tenant, fileId) ? source.copyOf : NO_IMAGE;
  }
  const documentId = await findProductImageDocumentId(trx, tenant, source.productId);
  return documentId
    ? { ...NO_IMAGE, image_document_id: documentId, image_file_id: await keepCurrentPreview(trx, tenant, documentId) }
    : NO_IMAGE;
}

/**
 * Run `write` with the line's picture in the same transaction that marks the file. A line that can
 * have no picture is written exactly as before, on the caller's connection and without the columns.
 */
export async function withQuoteLineImage<T>(
  conn: Knex | Knex.Transaction,
  tenant: string,
  source: QuoteLineImageSource | null,
  write: (conn: Knex | Knex.Transaction, image: Partial<QuoteLineImage>) => Promise<T>,
): Promise<T> {
  if (!source) return write(conn, {});
  return withTransaction(conn, async (trx) => write(trx, await resolveQuoteLineImage(trx, tenant, source)));
}

/**
 * Previews are made in the background. Before a quote is sent, make the ones its pictures still wait
 * for, once. A failure is logged here; the send then leaves that picture out and records it.
 */
export async function generatePendingQuotePreviews(
  conn: Knex | Knex.Transaction,
  tenant: string,
  quoteId: string,
  generatePreviews: (documentId: string) => Promise<unknown>,
): Promise<void> {
  const pending: string[] = await tenantDb(conn, tenant).table('quote_items')
    .where({ quote_id: quoteId })
    .whereNotNull('image_document_id')
    .whereNull('image_file_id')
    .pluck('image_document_id');
  if (pending.length === 0) return;
  const missing: string[] = await tenantDb(conn, tenant).table('documents')
    .whereIn('document_id', [...new Set(pending)])
    .whereNull('preview_file_id')
    .pluck('document_id');
  for (const documentId of missing) {
    try {
      await runWithTenant(tenant, () => generatePreviews(documentId));
    } catch (error) {
      logger.warn('[generatePendingQuotePreviews] No preview for a quote picture', {
        tenant, quoteId, documentId, error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

/**
 * Store every picture the quote still follows through its document, as the quote leaves the MSP's
 * hands. A picture without a preview is dropped, so it cannot appear later on a sent quote.
 * Returns the names of the lines that lost theirs.
 */
export async function fixQuoteLineImages(
  trx: Knex.Transaction,
  tenant: string,
  quoteId: string,
): Promise<string[]> {
  const lines = () => tenantDb(trx, tenant).table('quote_items').where({ quote_id: quoteId });
  const pending: Array<{ quote_item_id: string; image_document_id: string; description: string }> = await lines()
    .whereNotNull('image_document_id')
    .whereNull('image_file_id')
    .orderBy('display_order')
    .select('quote_item_id', 'image_document_id', 'description');

  const leftOut: string[] = [];
  for (const line of pending) {
    const fileId = await keepCurrentPreview(trx, tenant, line.image_document_id);
    await lines().where({ quote_item_id: line.quote_item_id })
      .update(fileId ? { image_file_id: fileId } : { image_document_id: null });
    if (!fileId) leftOut.push(line.description);
  }
  return leftOut;
}
