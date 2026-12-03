import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import logger from '@alga-psa/core/logger';
import { formatBlockNoteContent, type RichTextRenderOptions } from '@alga-psa/formatting/blocknoteUtils';
import { sanitizeEmailHtml } from '@alga-psa/shared/lib/email/sanitizeEmailHtml';
import type { EmailAttachment } from '../../../types/email.types';
import { optionalEmailData } from '../../notifications/optionalEmailData';
import { rewriteTicketImagesToCid } from './ticketCommentInlineImageEmail';

const NO_DESCRIPTION = 'No description provided.';

function safeString(value?: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * The raw (BlockNote or plain) description of a ticket as the email handlers see
 * it: the `attributes.description` the ticket row carries, else a `description`
 * column. With `commentFallback`, an email-ingested ticket whose inbound body was
 * stored as the first comment falls back to that comment, so the summary emails
 * carry the user's original message instead of "No description provided."
 */
export async function resolveTicketRawDescription(
  ticket: Record<string, unknown>,
  commentFallback?: { db: Knex; tenantId: string }
): Promise<string> {
  return (await resolveTicketDescriptionSource(ticket, commentFallback)).rawDescription;
}

export async function resolveTicketDescriptionSource(
  ticket: Record<string, unknown>,
  commentFallback?: { db: Knex; tenantId: string }
): Promise<{ rawDescription: string; commentId?: string }> {
  const attributes = ticket.attributes;
  let rawDescription = '';
  let commentId: string | undefined;
  if (attributes && typeof attributes === 'object' && 'description' in attributes) {
    rawDescription = safeString((attributes as Record<string, unknown>).description);
  }
  if (!rawDescription && 'description' in ticket) {
    rawDescription = safeString(ticket.description);
  }
  if (!rawDescription && commentFallback && ticket.ticket_id) {
    const descriptionComment = await tenantDb(commentFallback.db, commentFallback.tenantId)
      .table('comments')
      .select('note', 'comment_id')
      .where({ ticket_id: ticket.ticket_id })
      .orderBy('created_at', 'asc')
      .first();
    if (descriptionComment?.note) {
      rawDescription = safeString(descriptionComment.note);
      commentId = descriptionComment.comment_id;
    }
  }
  return { rawDescription, ...(commentId ? { commentId } : {}) };
}

export interface TicketDescriptionEmailParts {
  /** text/plain rendition (Markdown-flavoured on purpose), or the no-description fallback. */
  text: string;
  /** Sanitised HTML rendition for an HTML body; inline images point at `attachments`. */
  html: string;
  /** Inline images of the description, as CID parts the send must carry. */
  attachments: EmailAttachment[];
}

/**
 * Both renditions of a ticket description for one email: the text rendition for
 * the text/plain part and sanitised HTML for the HTML body, so a template never
 * prints Markdown source (`![](...)`, `**bold**`, `[text](url)`) at a reader.
 *
 * `inlineImages` (default on) sends the description's images as CID attachments,
 * exactly like comment emails: a relative `/api/documents/view/...` src is dead
 * in every mail client. Only the sends whose template renders `descriptionHtml`
 * ask for them — an email that never shows the description would otherwise
 * carry its images as orphan attachments.
 */
export async function buildTicketDescriptionEmailParts(params: {
  db: Knex;
  tenantId: string;
  ticketId: string;
  rawDescription: string;
  inlineImages?: boolean;
  renderOptions?: RichTextRenderOptions;
}): Promise<TicketDescriptionEmailParts> {
  const { db, tenantId, ticketId, rawDescription, inlineImages = true } = params;

  // formatBlockNoteContent returns { html:'', text:'' } when the input is empty
  // or is a BlockNote blob with no extractable text — do NOT fall back to
  // rawDescription here because it may be raw JSON we'd leak into the email.
  const formatting = formatBlockNoteContent(rawDescription, params.renderOptions);
  const descriptionText = formatting.text.trim();
  const text = descriptionText || NO_DESCRIPTION;
  // The HTML rendition can derive from an untrusted inbound email body and is
  // inserted unescaped ({{{ }}}) by the templates, so it goes through the shared
  // email sanitiser. Fall back to the escaped paragraph.
  const escapedFallback = `<p>${escapeHtml(text)}</p>`;
  if (!descriptionText) {
    return { text, html: escapedFallback, attachments: [] };
  }

  if (!inlineImages) {
    return {
      text,
      html: await sanitizedOrFallback(formatting.html, escapedFallback, { tenantId, ticketId }),
      attachments: [],
    };
  }

  // Inline images are optional: without them the description still goes out as HTML.
  const imageRewrite = await optionalEmailData(
    'the description inline images',
    { html: formatting.html, attachments: [] as EmailAttachment[], outcomes: [] },
    () => rewriteTicketImagesToCid({
      db,
      tenantId,
      ticketId,
      html: formatting.html,
      cidScope: 'description',
    }),
    { tenantId, ticketId }
  );

  imageRewrite.outcomes.forEach((outcome) => {
    logger.info('[TicketEmailSubscriber] Description inline image processing outcome', {
      tenantId,
      ticketId,
      sourceUrl: outcome.sourceUrl,
      resolvedFileId: outcome.resolvedFileId,
      strategy: outcome.strategy,
      reason: outcome.reason,
    });
  });

  const html = await sanitizedOrFallback(imageRewrite.html, escapedFallback, { tenantId, ticketId });
  return {
    text,
    html,
    // Images the fallback HTML cannot reference would ride along as stray parts.
    attachments: html === escapedFallback ? [] : imageRewrite.attachments,
  };
}

/**
 * The sanitised HTML, or the escaped paragraph when nothing survives. Sanitising
 * loads jsdom and DOMPurify on first use, so it is the one step here that can
 * fail on infrastructure rather than content: that costs the description's
 * formatting, never the email (the handlers whose templates only mention the
 * description could not fail on it before this helper existed).
 */
async function sanitizedOrFallback(
  html: string,
  escapedFallback: string,
  meta: { tenantId: string; ticketId: string }
): Promise<string> {
  const sanitized = await optionalEmailData(
    'the description HTML',
    undefined as string | undefined,
    () => sanitizeEmailHtml(html),
    meta
  );
  return sanitized || escapedFallback;
}
