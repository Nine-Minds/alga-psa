/**
 * Reads the pictures of quote lines for the PDF, the portal, the public link and the quote editor.
 * The bytes are embedded by the server: no document id or file id has to reach a client, and the
 * product document stays internal. A picture that cannot be read is logged and left out.
 */
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import type { IQuoteItem, QuoteViewModel, TemplateAst } from '@alga-psa/types';
import logger from '@alga-psa/core/logger';
import { readBoundedRenderAsset, type RenderAssetResolver } from '@alga-psa/core/rendering/isolatedRendering';
import { isProductArtifact } from '@alga-psa/storage/productArtifacts';
import { tenantDb } from '@alga-psa/db';
import { StorageProviderFactory, toJpegCopy } from '@alga-psa/storage';
import { generatePendingQuotePreviews } from '@alga-psa/shared/lib/quotes/quoteLineImages';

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

/** Images keyed by line. Template renders carry opaque references to the resolver cache. */
export async function embedQuoteImages(
  conn: Knex | Knex.Transaction,
  tenant: string,
  files: ReadonlyMap<string, string>,
  size: 'small' | 'preview',
  assets?: RenderAssetResolver,
): Promise<Record<string, string>> {
  const fileIds = [...new Set(files.values())];
  if (fileIds.length === 0) return {};

  if (assets) {
    const sources = new Map<string, string | null>();
    for (const fileId of fileIds) {
      // Quote-line access permits only the derived copy. A template document
      // URL still needs independent document authorization.
      // The view model can be bound as text as well as an image source.
      // Keep bytes in the resolver and expose only a render-local reference.
      const source = `https://quote-line.invalid/${randomUUID()}`;
      const available = await assets.stage(source, async (_source, limits) => {
        const file = await tenantDb(conn, tenant).table('external_files')
          .where({ file_id: fileId, is_deleted: false }).first();
        limits.signal.throwIfAborted();
        if (!file || isProductArtifact(file) || Number(file.file_size) > limits.maxBytes) return null;
        const provider = await StorageProviderFactory.createProvider();
        const bytes = await readBoundedRenderAsset(
          () => provider.getReadStream(file.storage_path, undefined, limits.signal), limits,
        );
        if (!bytes) return null;
        limits.signal.throwIfAborted();
        const jpeg = file.metadata?.context === 'document_preview' ? bytes : await toJpegCopy(bytes, size);
        return { bytes: jpeg, contentType: 'image/jpeg' };
      });
      sources.set(fileId, available ? source : null);
    }
    return Object.fromEntries([...files].flatMap(([key, fileId]) => {
      const source = sources.get(fileId);
      return source ? [[key, source]] : [];
    }));
  }

  const rows: Array<{ file_id: string; storage_path: string; file_size: string | number; metadata: { context?: string } | null }> = await tenantDb(conn, tenant)
    .table('external_files')
    .where({ is_deleted: false })
    .whereIn('file_id', fileIds)
    .select('file_id', 'storage_path', 'file_size', 'metadata');
  const stored = new Map(rows.map((row) => [row.file_id, row]));
  const embedded = new Map<string, string>();
  const provider = rows.length > 0 ? await StorageProviderFactory.createProvider() : null;

  const queue = [...fileIds];
  const readNext = async (): Promise<void> => {
    for (let fileId = queue.shift(); fileId; fileId = queue.shift()) {
      try {
        const file = stored.get(fileId);
        if (!file || !provider) throw new Error('file not found');
        const bytes = await provider.download(file.storage_path);
        // An older preview can be the uploaded file itself, which must not reach a client.
        const isPreviewJpeg = file.metadata?.context === 'document_preview';
        const jpeg = size === 'preview' && isPreviewJpeg ? bytes : await toJpegCopy(bytes, size);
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

/** Fills `image_url`. Given a layout that does not show it, reads no file at all. */
export async function attachQuoteLineImages(
  conn: Knex | Knex.Transaction,
  tenant: string,
  viewModel: QuoteViewModel,
  templateAst?: TemplateAst,
  assets?: RenderAssetResolver,
): Promise<void> {
  if (templateAst && !JSON.stringify(templateAst).includes('image_url')) return;
  const findFiles = async (signal?: AbortSignal) => {
    const items: QuoteLine[] = await tenantDb(conn, tenant).table('quote_items')
      .where({ quote_id: viewModel.quote_id })
      .where((query) => query.whereNotNull('image_file_id').orWhereNotNull('image_document_id'))
      .select('quote_item_id', 'image_document_id', 'image_file_id');
    signal?.throwIfAborted();
    return resolveQuoteLineImageFiles(conn, tenant, items);
  };
  const files = assets ? await assets.run(findFiles).catch((error) => {
    if (error instanceof Error && error.name === 'AbortError') return new Map<string, string>();
    throw error;
  }) : await findFiles();
  const images = await embedQuoteImages(conn, tenant, files, 'preview', assets);
  // Every other collection of the view model (by cadence, location, phase, kind) holds these same objects.
  for (const item of viewModel.line_items) {
    item.image_url = images[item.quote_item_id] ?? null;
  }
}

/** Before a quote is sent: one attempt to make the previews its pictures still wait for. */
export async function generatePendingQuoteImagePreviews(
  conn: Knex | Knex.Transaction,
  tenant: string,
  quoteId: string,
): Promise<void> {
  await generatePendingQuotePreviews(conn, tenant, quoteId, async (documentId) => {
    const { generatePreviewsForDocument } = await import('@alga-psa/documents/lib/documentPreviewGenerator');
    await generatePreviewsForDocument(documentId);
  });
}
