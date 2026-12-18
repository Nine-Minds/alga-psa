import type { IDocument } from 'server/src/interfaces/document.interface';
import { StorageService } from '@alga-psa/storage/StorageService';
import { generatePreviewsForDocument } from '@alga-psa/documents/lib/documentPreviewGenerator';
import { NotFoundError } from '../../middleware/apiMiddleware';

export type DocumentVariant = 'thumbnail' | 'preview';

export interface DocumentVariantFile {
  buffer: Buffer;
  fileId: string;
  mimeType: string | null;
}

function isPreviewableMime(mimeType: string | null | undefined): boolean {
  const mime = (mimeType ?? '').toLowerCase();
  return mime.startsWith('image/') || mime === 'application/pdf' || mime.startsWith('video/');
}

/**
 * The cached thumbnail (200x200) or preview (800x600) of a document the caller has already
 * authorized. Documents uploaded before previews existed get theirs generated on first request.
 */
export async function loadDocumentVariant(document: IDocument, variant: DocumentVariant): Promise<DocumentVariantFile> {
  const column = variant === 'thumbnail' ? 'thumbnail_file_id' : 'preview_file_id';
  let fileId = document[column] ?? null;

  if (!fileId && !document.preview_generated_at && isPreviewableMime(document.mime_type)) {
    // Inline because this response needs the image. Reads from storage; the request never holds
    // the original in memory.
    try {
      const generated = await generatePreviewsForDocument(document.document_id);
      fileId = generated[column] ?? null;
    } catch (error) {
      console.error(`[documents] Preview backfill failed for document ${document.document_id}:`, error);
    }
  }

  if (!fileId) {
    throw new NotFoundError(`Document ${variant} not available`);
  }

  const result = await StorageService.downloadFile(fileId);
  return { buffer: result.buffer, fileId, mimeType: result.metadata.mime_type ?? null };
}
