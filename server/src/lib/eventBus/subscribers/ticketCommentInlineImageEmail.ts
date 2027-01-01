import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { runWithTenant } from '@alga-psa/db';
import type { EmailAttachment } from '../../../types/email.types';
import { StorageService } from '@alga-psa/storage/StorageService';
import { resolveProviderAttachmentBudget } from '../../notifications/providerAttachmentBudget';

const IMG_SRC_REGEX = /<img\b[^>]*\bsrc=(["'])(.*?)\1/gi;
const DOCUMENT_VIEW_PATH_REGEX = /^\/api\/documents\/view\/([^/?#]+)$/i;
const DEFAULT_MAX_INLINE_IMAGE_BYTES = 5 * 1024 * 1024;
const DEFAULT_MAX_INLINE_IMAGE_TOTAL_BYTES = 15 * 1024 * 1024;
const DEFAULT_MAX_INLINE_IMAGE_COUNT = 10;

export interface InlineImageRewriteOutcome {
  sourceUrl: string;
  resolvedFileId?: string;
  strategy: 'cid' | 'url-fallback';
  reason:
    | 'converted_to_cid'
    | 'not_document_view_url'
    | 'missing_file_id'
    | 'not_ticket_document'
    | 'non_image_document'
    | 'attachment_count_exceeded'
    | 'attachment_over_max_bytes'
    | 'attachment_total_bytes_exceeded'
    | 'storage_download_failed';
}

interface InlineImageRewriteLimits {
  maxInlineImageBytes: number;
  maxInlineImageTotalBytes: number;
  maxInlineImageCount: number;
}

function parsePositiveInteger(
  value: string | undefined,
  fallback: number,
  max: number
): number {
  if (!value) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.max(1, Math.min(max, Math.floor(parsed)));
}

/**
 * The configured limits, never above what the tenant's provider accepts
 * (`providerBudgetBytes`, `undefined` when that is unknown). An attachment the
 * provider refuses costs the whole email, so an image that does not fit keeps
 * its URL instead.
 */
function resolveInlineImageRewriteLimits(
  limits?: Partial<InlineImageRewriteLimits>,
  providerBudgetBytes?: number
): InlineImageRewriteLimits {
  const maxInlineImageBytes = parsePositiveInteger(
    process.env.TICKET_COMMENT_EMAIL_INLINE_IMAGE_MAX_BYTES,
    DEFAULT_MAX_INLINE_IMAGE_BYTES,
    50 * 1024 * 1024
  );
  const maxInlineImageTotalBytes = parsePositiveInteger(
    process.env.TICKET_COMMENT_EMAIL_INLINE_IMAGE_MAX_TOTAL_BYTES,
    DEFAULT_MAX_INLINE_IMAGE_TOTAL_BYTES,
    100 * 1024 * 1024
  );
  const maxInlineImageCount = parsePositiveInteger(
    process.env.TICKET_COMMENT_EMAIL_INLINE_IMAGE_MAX_COUNT,
    DEFAULT_MAX_INLINE_IMAGE_COUNT,
    50
  );

  // A provider ceiling of 0 (it takes no attachments at all) must win over the
  // one-byte floor the configured limits keep.
  const providerCeiling = providerBudgetBytes === undefined ? Number.POSITIVE_INFINITY : providerBudgetBytes;
  const clamp = (value: number, hardCap: number) =>
    Math.min(providerCeiling, Math.max(1, Math.min(hardCap, Math.floor(value))));

  return {
    maxInlineImageBytes: clamp(limits?.maxInlineImageBytes ?? maxInlineImageBytes, 50 * 1024 * 1024),
    maxInlineImageTotalBytes: clamp(limits?.maxInlineImageTotalBytes ?? maxInlineImageTotalBytes, 100 * 1024 * 1024),
    maxInlineImageCount: Math.max(1, Math.min(50, Math.floor(limits?.maxInlineImageCount ?? maxInlineImageCount))),
  };
}

export interface RewriteTicketImagesResult {
  html: string;
  attachments: EmailAttachment[];
  outcomes: InlineImageRewriteOutcome[];
}

/**
 * Which part of the ticket the rewritten HTML comes from. It only names the CID,
 * so a description image and a comment image of the same file stay distinct parts.
 */
export type TicketImageCidScope = 'comment' | 'description';

export function extractImageSourcesFromHtml(html: string): string[] {
  if (!html || typeof html !== 'string') return [];
  const sources: string[] = [];
  let match: RegExpExecArray | null;
  IMG_SRC_REGEX.lastIndex = 0;
  while ((match = IMG_SRC_REGEX.exec(html)) !== null) {
    const src = (match[2] || '').trim();
    if (!src) continue;
    sources.push(src);
  }
  return sources;
}

export function extractDocumentViewFileId(src: string): string | null {
  if (!src || typeof src !== 'string') return null;

  try {
    const url = new URL(src, 'https://example.invalid');
    const match = DOCUMENT_VIEW_PATH_REGEX.exec(url.pathname);
    if (!match?.[1]) return null;
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

/**
 * The same body with its images removed, for a message that must not carry them: an
 * `/api/documents/view/...` source is authenticated, so an image left in a rendering nobody
 * inlined is a broken reference for every recipient outside the app — and the files of an
 * earlier comment are not a later message's to send.
 */
export function stripTicketImagesFromHtml(html: string): string {
  if (!html || typeof html !== 'string') return '';
  return html.replace(/<img\b[^>]*>/gi, '');
}

function rewriteHtmlImageSources(html: string, replacementMap: Map<string, string>): string {
  if (replacementMap.size === 0) return html;
  return html.replace(IMG_SRC_REGEX, (fullMatch: string, quote: string, srcValue: string) => {
    const replacement = replacementMap.get(srcValue.trim());
    if (!replacement) return fullMatch;
    return fullMatch.replace(`${quote}${srcValue}${quote}`, `${quote}${replacement}${quote}`);
  });
}

function buildInlineCid(params: {
  scope: TicketImageCidScope;
  ticketId: string;
  fileId: string;
  index: number;
}): string {
  const { scope, ticketId, fileId, index } = params;
  return `ticket-${scope}-${ticketId}-${fileId}-${index + 1}@alga-psa`;
}

/** Must stay in sync with `buildInlineCid`. */
const INLINE_CID_REGEX = /^ticket-(?:comment|description)-.+@alga-psa$/;

/**
 * True only for the CIDs this module mints. Those parts exist solely because the
 * rewritten body points at them, so one that the finally rendered body does not
 * reference is dead weight. Other senders assign a CID to a part that is also an
 * attachment in its own right (a comment's image file, which the "Attached
 * files" list deliberately omits), and dropping those would lose the file.
 */
export function isInlineTicketImageCid(cid: string | undefined): boolean {
  return Boolean(cid && INLINE_CID_REGEX.test(cid));
}

function isImageMimeType(mimeType: string | null | undefined): boolean {
  return Boolean(mimeType && mimeType.toLowerCase().startsWith('image/'));
}

/**
 * Turns the `/api/documents/view/...` images of one ticket rendition (a comment
 * body or the ticket description) into CID attachments. Every image must be a
 * document of this ticket; anything else keeps its URL, and so does an image
 * that does not fit the configured limits or the tenant provider's attachment
 * allowance — a provider refuses an oversized attachment by refusing the
 * message, which would cost the notification itself.
 */
export async function rewriteTicketImagesToCid(params: {
  db: Knex;
  tenantId: string;
  ticketId: string;
  html: string;
  cidScope: TicketImageCidScope;
  limits?: Partial<InlineImageRewriteLimits>;
}): Promise<RewriteTicketImagesResult> {
  const imageSources = extractImageSourcesFromHtml(params.html);
  if (imageSources.length === 0) {
    return {
      html: params.html,
      attachments: [],
      outcomes: [],
    };
  }

  const uniqueSources = Array.from(new Set(imageSources));
  const sourceFileIds = new Map<string, string>();
  const outcomes: InlineImageRewriteOutcome[] = [];

  for (const source of uniqueSources) {
    const fileId = extractDocumentViewFileId(source);
    if (!fileId) {
      outcomes.push({
        sourceUrl: source,
        strategy: 'url-fallback',
        reason: 'not_document_view_url',
      });
      continue;
    }
    sourceFileIds.set(source, fileId);
  }

  if (sourceFileIds.size === 0) {
    return {
      html: params.html,
      attachments: [],
      outcomes,
    };
  }

  const fileIds = Array.from(new Set(sourceFileIds.values()));
  const db = tenantDb(params.db, params.tenantId);
  const ticketImageDocumentsQuery = db.table('documents as d');
  db.tenantJoin(ticketImageDocumentsQuery, 'document_associations as da', 'da.document_id', 'd.document_id');

  const ticketImageDocuments = await ticketImageDocumentsQuery
    .whereIn('d.file_id', fileIds)
    .andWhere('da.entity_type', 'ticket')
    .andWhere('da.entity_id', params.ticketId)
    .select('d.document_id', 'd.document_name', 'd.file_id', 'd.mime_type', 'd.file_size');

  const managedFiles = ticketImageDocuments.length ? await db.table('ticket_comment_attachments')
    .whereIn('document_id', ticketImageDocuments.map((doc: any) => doc.document_id)).select('document_id') : [];
  const managedIds = new Set(managedFiles.map(row => row.document_id));
  const documentByFileId = new Map(
    ticketImageDocuments
      .filter((doc: any) => !managedIds.has(doc.document_id))
      .filter((doc: any) => typeof doc.file_id === 'string' && doc.file_id.length > 0)
      .map((doc: any) => [doc.file_id as string, doc])
  );

  // Asked for only once there is a ticket image to weigh, so an email with no
  // inline image never pays for a provider-settings read.
  const limits = resolveInlineImageRewriteLimits(
    params.limits,
    documentByFileId.size > 0 ? await resolveProviderAttachmentBudget(params.tenantId) : undefined
  );

  const attachments: EmailAttachment[] = [];
  let totalInlineAttachmentBytes = 0;
  const replacementMap = new Map<string, string>();

  for (const [source, fileId] of sourceFileIds.entries()) {
    const document = documentByFileId.get(fileId);
    if (!document) {
      outcomes.push({
        sourceUrl: source,
        resolvedFileId: fileId,
        strategy: 'url-fallback',
        reason: 'not_ticket_document',
      });
      continue;
    }

    if (!isImageMimeType(document.mime_type)) {
      outcomes.push({
        sourceUrl: source,
        resolvedFileId: fileId,
        strategy: 'url-fallback',
        reason: 'non_image_document',
      });
      continue;
    }

    if (attachments.length >= limits.maxInlineImageCount) {
      outcomes.push({
        sourceUrl: source,
        resolvedFileId: fileId,
        strategy: 'url-fallback',
        reason: 'attachment_count_exceeded',
      });
      continue;
    }

    // A provider that accepts no attachments leaves no room for any image, so
    // none is downloaded first.
    const declaredSize = Number(document.file_size || 0);
    const declaredTooLarge = Number.isFinite(declaredSize) && declaredSize > 0 && declaredSize > limits.maxInlineImageBytes;
    if (limits.maxInlineImageBytes <= 0 || declaredTooLarge) {
      outcomes.push({
        sourceUrl: source,
        resolvedFileId: fileId,
        strategy: 'url-fallback',
        reason: 'attachment_over_max_bytes',
      });
      continue;
    }

    try {
      // The storage layer resolves its tenant from async context, which an
      // event subscriber has not entered.
      const downloadResult = await runWithTenant(params.tenantId, () => StorageService.downloadFile(fileId));
      const inlineBytes = Buffer.isBuffer(downloadResult.buffer)
        ? downloadResult.buffer.length
        : Buffer.byteLength(String(downloadResult.buffer || ''), 'utf-8');
      if (inlineBytes > limits.maxInlineImageBytes) {
        outcomes.push({
          sourceUrl: source,
          resolvedFileId: fileId,
          strategy: 'url-fallback',
          reason: 'attachment_over_max_bytes',
        });
        continue;
      }
      if (totalInlineAttachmentBytes + inlineBytes > limits.maxInlineImageTotalBytes) {
        outcomes.push({
          sourceUrl: source,
          resolvedFileId: fileId,
          strategy: 'url-fallback',
          reason: 'attachment_total_bytes_exceeded',
        });
        continue;
      }
      const cid = buildInlineCid({
        scope: params.cidScope,
        ticketId: params.ticketId,
        fileId,
        index: attachments.length,
      });

      attachments.push({
        filename: document.document_name || `inline-image-${attachments.length + 1}`,
        content: downloadResult.buffer,
        contentType: downloadResult.metadata.mime_type || document.mime_type || 'application/octet-stream',
        cid,
      });
      totalInlineAttachmentBytes += inlineBytes;

      replacementMap.set(source, `cid:${cid}`);
      outcomes.push({
        sourceUrl: source,
        resolvedFileId: fileId,
        strategy: 'cid',
        reason: 'converted_to_cid',
      });
    } catch (error) {
      console.warn('[TicketEmailSubscriber] inline image download failed', {
        tenantId: params.tenantId,
        fileId,
        error: error instanceof Error ? error.message : String(error),
      });
      outcomes.push({
        sourceUrl: source,
        resolvedFileId: fileId,
        strategy: 'url-fallback',
        reason: 'storage_download_failed',
      });
    }
  }

  return {
    html: rewriteHtmlImageSources(params.html, replacementMap),
    attachments,
    outcomes,
  };
}
