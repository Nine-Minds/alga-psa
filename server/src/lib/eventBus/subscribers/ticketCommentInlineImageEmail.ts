import type { Knex } from 'knex';
import { runWithTenant, tenantDb } from '@alga-psa/db';
import logger from '@alga-psa/core/logger';
import type { EmailAttachment } from '../../../types/email.types';
import { StorageService } from '@alga-psa/storage/StorageService';
import { isProtectedDocumentUrl, referencedDocumentFileId } from '../../notifications/ticketEmailContentPolicy';
import { resolveProviderAttachmentBudget } from '../../notifications/providerAttachmentBudget';

const IMG_TAG_REGEX = /<img\b[^>]*>/gi;
// Anchored on whitespace so `data-src=` and similar attributes never match.
const IMG_SRC_ATTRIBUTE_REGEX = /(\s)src\s*=\s*(["'])(.*?)\2/i;
const IMG_SRCSET_ATTRIBUTE_REGEX = /\s(?:srcset|data-src|data-srcset)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi;
const DEFAULT_MAX_INLINE_IMAGE_BYTES = 5 * 1024 * 1024;
const DEFAULT_MAX_INLINE_IMAGE_TOTAL_BYTES = 15 * 1024 * 1024;
const DEFAULT_MAX_INLINE_IMAGE_COUNT = 10;

export interface InlineImageRewriteOutcome {
  sourceUrl: string;
  resolvedFileId?: string;
  strategy: 'cid' | 'url-fallback' | 'placeholder';
  reason:
    | 'converted_to_cid'
    | 'audience_not_internal'
    | 'not_document_view_url'
    | 'unverified_document_url'
    | 'missing_file_id'
    | 'not_ticket_document'
    | 'non_image_document'
    | 'authorization_denied'
    | 'attachments_not_supported'
    | 'attachment_type_blocked'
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

export interface TicketInlineImageDocument {
  document_id: string;
  document_name: string | null;
  file_id: string;
  mime_type: string | null;
  file_size: number | string | null;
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

/** The quoted `src` of one `<img>` tag; the single parser both passes use. */
function imageTagSource(tag: string): string | null {
  const src = IMG_SRC_ATTRIBUTE_REGEX.exec(tag)?.[3]?.trim();
  return src || null;
}

export function extractImageSourcesFromHtml(html: string): string[] {
  if (!html || typeof html !== 'string') return [];
  const sources: string[] = [];
  for (const tag of html.match(IMG_TAG_REGEX) ?? []) {
    const src = imageTagSource(tag);
    if (src) sources.push(src);
  }
  return sources;
}

export function extractDocumentViewFileId(src: string): string | null {
  return referencedDocumentFileId(src, 'view');
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]!);
}

/**
 * Applies the per-source decisions. `strict` (recipient policy) fails closed:
 * an image whose source was not explicitly approved, including one without a
 * parseable quoted `src`, becomes the marker, and alternate sources are dropped.
 */
function rewriteHtmlImageSources(
  html: string,
  replacementMap: Map<string, string | null>,
  missingImageText: string,
  strict: boolean,
): string {
  if (replacementMap.size === 0 && !strict) return html;
  const marker = `<span>${escapeHtml(missingImageText)}</span>`;
  return html.replace(IMG_TAG_REGEX, (tag: string) => {
    const source = imageTagSource(tag);
    if (!source || !replacementMap.has(source)) return strict ? marker : tag;
    const replacement = replacementMap.get(source);
    if (!replacement) return marker;
    const kept = strict ? tag.replace(IMG_SRCSET_ATTRIBUTE_REGEX, '') : tag;
    if (replacement === source) return kept;
    return kept.replace(IMG_SRC_ATTRIBUTE_REGEX, (_match, space: string) => `${space}src="${escapeHtml(replacement)}"`);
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
 *
 * With `authorizeDocument` (recipient policy), an image that cannot be inlined
 * for every recipient is replaced by `missingImageText` instead of keeping a URL.
 */
export async function rewriteTicketImagesToCid(params: {
  db: Knex;
  tenantId: string;
  ticketId: string;
  html: string;
  cidScope: TicketImageCidScope;
  authorizeDocument?: (documentId: string, document: TicketInlineImageDocument) => Promise<boolean>;
  missingImageText?: string;
  allowInlineImages?: boolean;
  supportsAttachments?: boolean;
  blockedAttachmentExtensions?: readonly string[];
  limits?: Partial<InlineImageRewriteLimits>;
}): Promise<RewriteTicketImagesResult> {
  const enforceRecipientPolicy = Boolean(params.authorizeDocument);
  const missingImageText = params.missingImageText ?? '';
  if ((enforceRecipientPolicy || params.allowInlineImages === false) && !missingImageText.trim()) {
    throw new Error('An unavailable inline-image marker is required');
  }
  const strict = enforceRecipientPolicy || params.allowInlineImages === false;
  const imageSources = extractImageSourcesFromHtml(params.html);
  if (imageSources.length === 0) {
    return {
      html: strict ? rewriteHtmlImageSources(params.html, new Map(), missingImageText, true) : params.html,
      attachments: [],
      outcomes: [],
    };
  }

  const uniqueSources = Array.from(new Set(imageSources));
  const sourceFileIds = new Map<string, string>();
  const replacementMap = new Map<string, string | null>();
  const outcomes: InlineImageRewriteOutcome[] = [];

  for (const source of uniqueSources) {
    if (params.allowInlineImages === false) {
      replacementMap.set(source, null);
      outcomes.push({ sourceUrl: source, strategy: 'placeholder', reason: 'audience_not_internal' });
      continue;
    }
    const fileId = extractDocumentViewFileId(source);
    if (!fileId) {
      const protectedDocument = isProtectedDocumentUrl(source);
      const externallyRenderable = !protectedDocument && /^(?:https?:\/\/|data:image\/|cid:)/i.test(source);
      if (enforceRecipientPolicy) replacementMap.set(source, externallyRenderable ? source : null);
      outcomes.push({
        sourceUrl: source,
        strategy: !enforceRecipientPolicy || externallyRenderable ? 'url-fallback' : 'placeholder',
        reason: protectedDocument ? 'unverified_document_url' : 'not_document_view_url',
      });
      continue;
    }
    sourceFileIds.set(source, fileId);
  }

  if (sourceFileIds.size === 0) {
    return {
      html: rewriteHtmlImageSources(params.html, replacementMap, missingImageText, strict),
      attachments: [],
      outcomes,
    };
  }

  const fileIds = Array.from(new Set(sourceFileIds.values()));
  const db = tenantDb(params.db, params.tenantId);
  const ticketImageDocumentsQuery = db.table('documents as d');
  db.tenantJoin(ticketImageDocumentsQuery, 'document_associations as da', 'da.document_id', 'd.document_id');

  const ticketImageDocuments: TicketInlineImageDocument[] = await ticketImageDocumentsQuery
    .whereIn('d.file_id', fileIds)
    .andWhere('da.entity_type', 'ticket')
    .andWhere('da.entity_id', params.ticketId)
    .select('d.document_id', 'd.document_name', 'd.file_id', 'd.mime_type', 'd.file_size');

  const managedFiles = ticketImageDocuments.length ? await db.table('ticket_comment_attachments')
    .whereIn('document_id', ticketImageDocuments.map(doc => doc.document_id)).select('document_id') : [];
  const managedIds = new Set(managedFiles.map(row => row.document_id));
  const documentByFileId = new Map(
    ticketImageDocuments
      .filter(doc => !managedIds.has(doc.document_id))
      .filter(doc => typeof doc.file_id === 'string' && doc.file_id.length > 0)
      .map(doc => [doc.file_id, doc])
  );

  // Asked for only once there is a ticket image to weigh, so an email with no
  // inline image never pays for a provider-settings read.
  const limits = resolveInlineImageRewriteLimits(
    params.limits,
    documentByFileId.size > 0 ? await resolveProviderAttachmentBudget(params.tenantId) : undefined
  );

  const attachments: EmailAttachment[] = [];
  let totalInlineAttachmentBytes = 0;
  const decisions = new Map<string, {
    replacement: string | null;
    strategy: InlineImageRewriteOutcome['strategy'];
    reason: InlineImageRewriteOutcome['reason'];
  }>();

  for (const [source, fileId] of sourceFileIds.entries()) {
    const record = (decision: {
      replacement: string | null;
      strategy: InlineImageRewriteOutcome['strategy'];
      reason: InlineImageRewriteOutcome['reason'];
    }) => {
      const resolved = !enforceRecipientPolicy && decision.strategy === 'placeholder'
        ? { ...decision, replacement: source, strategy: 'url-fallback' as const }
        : decision;
      decisions.set(fileId, decision);
      replacementMap.set(source, resolved.replacement);
      outcomes.push({ sourceUrl: source, resolvedFileId: fileId, strategy: resolved.strategy, reason: resolved.reason });
    };
    const cached = decisions.get(fileId);
    if (cached) {
      record(cached);
      continue;
    }

    const document = documentByFileId.get(fileId);
    if (!document) {
      record({ replacement: null, strategy: 'placeholder', reason: 'not_ticket_document' });
      continue;
    }

    if (!isImageMimeType(document.mime_type)) {
      record({ replacement: null, strategy: 'placeholder', reason: 'non_image_document' });
      continue;
    }

    if (params.authorizeDocument && !await params.authorizeDocument(document.document_id, document)) {
      record({ replacement: null, strategy: 'placeholder', reason: 'authorization_denied' });
      continue;
    }

    if (params.supportsAttachments === false) {
      record({ replacement: null, strategy: 'placeholder', reason: 'attachments_not_supported' });
      continue;
    }

    const extension = document.document_name?.split('.').pop()?.toLowerCase();
    if (extension && params.blockedAttachmentExtensions?.some(blocked => blocked.toLowerCase() === extension)) {
      record({ replacement: null, strategy: 'placeholder', reason: 'attachment_type_blocked' });
      continue;
    }

    if (attachments.length >= limits.maxInlineImageCount) {
      record({ replacement: null, strategy: 'placeholder', reason: 'attachment_count_exceeded' });
      continue;
    }

    // A provider that accepts no attachments leaves no room for any image, so
    // none is downloaded first.
    const declaredSize = Number(document.file_size || 0);
    if (limits.maxInlineImageBytes <= 0 ||
      (Number.isFinite(declaredSize) && declaredSize > 0 && declaredSize > limits.maxInlineImageBytes)) {
      record({ replacement: null, strategy: 'placeholder', reason: 'attachment_over_max_bytes' });
      continue;
    }

    try {
      // The storage layer resolves its tenant from async context, which an
      // event subscriber has not entered.
      const downloadResult = await runWithTenant(params.tenantId, () => StorageService.downloadFile(fileId));
      if (!Buffer.isBuffer(downloadResult.buffer)) {
        throw new Error('Storage returned an invalid inline-image buffer');
      }
      const mimeType = downloadResult.metadata.mime_type || document.mime_type;
      if (!isImageMimeType(mimeType)) {
        record({ replacement: null, strategy: 'placeholder', reason: 'non_image_document' });
        continue;
      }
      const inlineBytes = downloadResult.buffer.length;
      if (inlineBytes > limits.maxInlineImageBytes) {
        record({ replacement: null, strategy: 'placeholder', reason: 'attachment_over_max_bytes' });
        continue;
      }
      if (totalInlineAttachmentBytes + inlineBytes > limits.maxInlineImageTotalBytes) {
        record({ replacement: null, strategy: 'placeholder', reason: 'attachment_total_bytes_exceeded' });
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
        contentType: mimeType || 'application/octet-stream',
        cid,
      });
      totalInlineAttachmentBytes += inlineBytes;

      record({ replacement: `cid:${cid}`, strategy: 'cid', reason: 'converted_to_cid' });
    } catch (error) {
      logger.warn('[TicketEmail] Unable to retrieve inline image', {
        tenantId: params.tenantId,
        ticketId: params.ticketId,
        fileId,
        error: error instanceof Error ? error.message : String(error),
      });
      record({ replacement: null, strategy: 'placeholder', reason: 'storage_download_failed' });
    }
  }

  return {
    html: rewriteHtmlImageSources(params.html, replacementMap, missingImageText, strict),
    attachments,
    outcomes,
  };
}
