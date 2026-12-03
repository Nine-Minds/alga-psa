import { prepareCommentAttachmentEmail, recipientCanReceiveCommentFiles } from './ticketCommentAttachmentEmail';
import {
  messageRecipients,
  prepareTicketCommentRichTextEmail,
  prepareTicketDescriptionRichTextEmail,
  resolveTicketEmailAudience,
} from './ticketRichTextEmail';
import { isImageFile, redactTicketEmailRenderedContent, type TicketEmailAudiencePolicy } from './ticketEmailContentPolicy';
import { claimDelivery, finishDelivery, readDelivery, COMMENT_EMAIL_LEDGER, type DeliveryLedger, type DeliveryKey, type DeliveryFinishState } from '@shared/lib/deliveryLedger';
import { isPublicAttachmentComment } from '@shared/lib/ticketCommentAttachments';
import { randomUUID } from 'node:crypto';
import { type TenantDb, tenantDb } from '@alga-psa/db';
import { getConnection } from '../db/db';
// Note: Email sending is routed through TenantEmailService
import logger from '@alga-psa/core/logger';
import { TenantEmailService } from '@alga-psa/email';
import { StaticTemplateProcessor } from '@alga-psa/email';
import { EmailProviderError } from '@alga-psa/types';
import type { OutboundMailClass } from '@alga-psa/types';
import { getUserInfoForEmail, resolveEmailLocale } from '@alga-psa/notifications/notifications/emailLocaleResolver';
import { SupportedLocale } from '@alga-psa/core/i18n/config';
import Handlebars from 'handlebars';
import { EmailAddress, EmailAttachment } from '../../types/email.types';
import { normalizeTicketSubject } from './ticketSubject';
import { htmlToVisibleText } from '@shared/lib/email/replyParser';
import { AUTO_GENERATED_MAIL_HEADERS } from '@shared/lib/email/automatedMessage';
import { coManagedDeliverySeam } from '@shared/lib/coManagedDelivery';
import { projectCoManagedNotificationSnapshot } from '@alga-psa/co-managed/sharedWorkProjection';
import { persistReplyToken } from './replyTokenPersistence';
import { lookupEmailTemplate } from './emailTemplateLookup';
import { isTicketEmailTemplate, templateVariablesHiddenFromClients } from '@alga-psa/notifications/lib/templateVariables/ticketEmailAudience';
import { isInlineTicketImageCid } from '../eventBus/subscribers/ticketCommentInlineImageEmail';

/** The comment email in either rendering: the internal template or its client counterpart. */
const isTicketCommentTemplate = (template: string): boolean => isTicketEmailTemplate(template, 'ticket-comment-added');

const REPLY_BANNER_TEXT = '--- Please reply above this line ---';

const warnedHiddenVariables = new Set<string>();

/**
 * A client rendering of a ticket email only receives client-safe variables, so a template that
 * references any other ticket variable renders it empty for clients. A tenant's customized
 * template can do that without anyone noticing: warn, once per process for each tenant,
 * template and set of variables.
 */
function warnAboutVariablesHiddenFromClients(
  params: Pick<SendEmailParams, 'tenantId' | 'template' | 'context'>,
  templateText: string,
  templateSource: string,
): void {
  const recipient = params.context.recipient as { isInternal?: unknown } | undefined;
  if (recipient?.isInternal !== false) return;
  const hidden = templateVariablesHiddenFromClients(templateText);
  if (hidden.length === 0) return;
  const key = `${params.tenantId}:${params.template}:${hidden.join(',')}`;
  if (warnedHiddenVariables.has(key)) return;
  if (warnedHiddenVariables.size >= 1000) warnedHiddenVariables.clear();
  warnedHiddenVariables.add(key);
  logger.warn('[SendEventEmail] Template sent to a client references variables clients never receive; they render empty', {
    tenantId: params.tenantId,
    template: params.template,
    templateSource,
    variables: hidden,
  });
}
/**
 * An inline-only part is only worth sending if the rendered body shows it. A
 * caller attaches the images of the variable it expects the template to print,
 * but the template that actually renders is the tenant's if they have one: a
 * Description box still printing `ticket.description` instead of
 * `ticket.descriptionHtml` displays no image, and every unreferenced CID part
 * then shows up as a stray attachment on the message.
 *
 * Only the ticket inline-image CIDs are inline-only. A part with any other CID —
 * or none at all — is a file the recipient is meant to receive whether or not the
 * body links to it, so it is always kept.
 */
export function retainReferencedInlineAttachments(
  html: string,
  attachments: EmailAttachment[] | undefined,
): EmailAttachment[] | undefined {
  if (!attachments?.length) return attachments;
  const referencedCids = new Set<string>();
  const attributes = /\s(?:src|href|background)\s*=\s*(?:"cid:([^"]+)"|'cid:([^']+)'|cid:([^\s>]+))/gi;
  for (const match of html.matchAll(attributes)) referencedCids.add(match[1] || match[2] || match[3]);
  const cssUrls = /url\(\s*["']?cid:([^"')\s]+)["']?\s*\)/gi;
  for (const match of html.matchAll(cssUrls)) referencedCids.add(match[1]);
  const referenced = attachments.filter(
    (attachment) => !isInlineTicketImageCid(attachment.cid) || referencedCids.has(attachment.cid!),
  );
  return referenced.length === attachments.length ? attachments : referenced;
}

const EMAIL_SERVICE_DISABLED_MESSAGE = 'Email service is disabled or not configured';
const DEFAULT_REPLY_TOKEN_LIFETIME_DAYS = 30;

function getReplyTokenExpiry(now = Date.now()): Date {
  const configuredDays = Number(process.env.EMAIL_REPLY_TOKEN_LIFETIME_DAYS ?? DEFAULT_REPLY_TOKEN_LIFETIME_DAYS);
  return new Date(now + configuredDays * 24 * 60 * 60 * 1000);
}

function isEmailServiceDisabledErrorMessage(message: unknown): boolean {
  if (typeof message !== 'string') return false;
  return message.includes(EMAIL_SERVICE_DISABLED_MESSAGE) || message.includes('disabled or not configured');
}

/**
 * Extract provider failure identifiers for the notification failure log.
 * EmailProviderError stores its provider code in errorCode (not code) and
 * carries provider status/request-id on metadata; ordinary Error and non-Error
 * throws must not throw here.
 */
export function extractProviderErrorLogFields(error: unknown): {
  errorCode?: string;
  status?: number;
  requestId?: string;
} {
  const providerError = (error ?? undefined) as
    | { errorCode?: unknown; metadata?: Record<string, unknown> | undefined }
    | undefined;
  const errorCode = typeof providerError?.errorCode === 'string' ? providerError.errorCode : undefined;
  const metadata = providerError?.metadata;
  const status = metadata && Number.isFinite(Number(metadata.status)) ? Number(metadata.status) : undefined;
  const requestId = typeof metadata?.requestId === 'string' ? metadata.requestId : undefined;
  return { errorCode, status, requestId };
}

interface ReplyMarkerPayload {
  token: string;
  ticketId?: string;
  projectId?: string;
  commentId?: string;
  threadId?: string;
  extraMetadata?: Record<string, unknown>;
}

export interface SendEmailParams {
  mailClass: OutboundMailClass;
  boardId?: string;
  senderId?: string;
  tenantId: string;
  to: string;
  subject: string;
  template: string;
  context: Record<string, unknown>;
  /**
   * Optional entity context for downstream logging (e.g. ticket/project association).
   */
  entityType?: string;
  entityId?: string;
  /**
   * Optional contact association for outbound emails (when recipient is a contact).
   */
  contactId?: string;
  /**
   * Optional notification subtype association (links to notification_subtypes.id).
   */
  notificationSubtypeId?: number;
  /** Source publication when a bundle notification replies to a different ticket. */
  commentSource?: { ticketId: string; commentId: string };
  /** Persisted rich-text source used to reconstruct ticket descriptions on each send. */
  ticketDescriptionSource?: { ticketId: string; commentId?: string };
  /** Persisted resolution and its audience, rechecked before delivery and retry. */
  ticketResolutionSource?: { ticketId: string; commentId: string; audience: 'public' | 'authorized' };
  replyContext?: {
    ticketId?: string;
    projectId?: string;
    commentId?: string;
    threadId?: string;
    conversationToken?: string;
    /**
     * Default true. When false, no reply token is minted, no reply markers are added to the
     * body and no `email_reply_tokens` row is persisted. The `[Ticket #N]` subject and the
     * thread headers are kept, so a reply is matched by thread headers (which check the
     * sender) rather than by a token (which does not).
     */
    issueReplyToken?: boolean;
    /** Extra `email_reply_tokens.metadata` (co-managed `cm2:` tokens). Absent for native mail. */
    tokenMetadata?: Record<string, unknown>;
  };
  /**
   * Optional delivery-ledger claim for this single send (co-managed deliveries). When set, the
   * send claims `key` in `ledger` before the provider call and finishes it after, with the same
   * protocol base uses for comment attachments. Native sends never set it.
   */
  delivery?: { ledger: DeliveryLedger; key: DeliveryKey; extra?: Record<string, unknown>; ledgerTenant?: string };
  /** Serializable identity used to reauthorize a sponsor recipient on every immediate or delayed send. */
  coManagedRecipient?: { tenant: string; ticketId: string; commentId: string; relationshipId: string; sponsorTenant: string; principalId: string };
  /** Routing delivery is retried from its ledger by routing recovery, never as rendered mail. */
  coManagedRouting?: true;
  from?: EmailAddress;
  /**
   * Optional: explicitly specify recipient's locale
   * If not provided, will be resolved based on user preferences
   */
  locale?: SupportedLocale;
  /**
   * Optional: recipient user ID for locale resolution
   * If not provided, will attempt to lookup by email
   */
  recipientUserId?: string;
  /**
   * Optional: recipient client ID for locale resolution
   * Used when sending to contacts/clients without user accounts yet
   * Ensures client's defaultLocale preference is respected
   */
  recipientClientId?: string;
  /**
   * Optional: custom email headers for threading or other purposes.
   * Will be passed directly to the email provider.
   */
  headers?: Record<string, string>;
  /**
   * Optional: message attachments for outbound notification sends.
   */
  attachments?: EmailAttachment[];
  /**
   * Optional: specific provider ID to use for sending this email.
   * If provided, the system will attempt to use this provider instead of the tenant default.
   */
  providerId?: string;
  /**
   * Optional: real Cc/Bcc headers on this one message. Used by per-comment
   * one-off recipients; every layer below (TenantEmailService, the providers
   * and the email log) already understands them.
   */
  cc?: EmailAddress[];
  bcc?: EmailAddress[];
}

function projectSponsorEmailContext(context: Record<string, unknown>, redactions: readonly string[]): Record<string, unknown> {
  const ticket = (context.ticket && typeof context.ticket === 'object' ? context.ticket : {}) as Record<string, unknown>;
  const comment = (context.comment && typeof context.comment === 'object' ? context.comment : {}) as Record<string, unknown>;
  const projected = projectCoManagedNotificationSnapshot(redactions, {
    ticketTitle: ticket.title, ticketNumber: ticket.id, requesterName: ticket.requesterName,
    requesterEmail: ticket.requesterEmail, requesterPhone: ticket.requesterPhone,
    requesterContact: ticket.requesterContact, requesterDetails: ticket.requesterDetails,
    assignedToName: ticket.assignedToName, assignedToEmail: ticket.assignedToEmail,
    assignedDetails: ticket.assignedDetails, clientName: ticket.clientName, locationSummary: ticket.locationSummary,
    priority: ticket.priority, priorityColor: ticket.priorityColor, status: ticket.status,
    board: ticket.board, categoryDetails: ticket.categoryDetails, category: ticket.category, subcategory: ticket.subcategory,
    ticketUrl: ticket.url, description: ticket.description,
    metaLine: ticket.metaLine, authorName: comment.author, commentContent: comment.content,
    commentHtml: comment.html, commentPreview: comment.text, commentRawContent: comment.rawContent,
  });
  const safeTicket = { title: projected.ticketTitle ?? 'Shared ticket', id: projected.ticketNumber ?? 'Shared ticket',
    url: projected.ticketUrl,
    requesterName: projected.requesterName, requesterEmail: projected.requesterEmail, requesterPhone: projected.requesterPhone,
    requesterContact: projected.requesterContact, requesterDetails: projected.requesterDetails,
    assignedToName: projected.assignedToName, assignedToEmail: projected.assignedToEmail, assignedDetails: projected.assignedDetails,
    clientName: projected.clientName, locationSummary: projected.locationSummary, priority: projected.priority,
    priorityColor: projected.priorityColor, status: projected.status, board: projected.board,
    categoryDetails: projected.categoryDetails, category: projected.category, subcategory: projected.subcategory,
    description: projected.description, metaLine: projected.metaLine };
  const safeComment = projected.conversationSuppressed
    ? { content: '', html: '', text: '', plainText: '', rawContent: null, author: 'A team member' }
    : { content: projected.commentContent, html: projected.commentHtml, text: projected.commentPreview,
      plainText: projected.commentPreview, rawContent: projected.commentRawContent,
      author: projected.authorName ?? 'A team member', isInternal: comment.isInternal };
  // `recipient` is set per recipient by the ticket email subscriber and names nobody.
  return { ticket: safeTicket, comment: safeComment, ...(context.recipient ? { recipient: context.recipient } : {}) };
}

const PREHEADER_MAX_CHARS = 140;
const HIDDEN_STYLE = 'display:none;max-height:0;overflow:hidden;';
/**
 * Invisible padding after the preheader excerpt. Mail clients build the preview from all text in
 * order, hidden or not, so without it the preview reads the excerpt and then the same opening
 * lines again from the visible body. The filler fills the preview width so the body is not reached.
 */
const PREHEADER_FILLER = '&zwnj;&nbsp;'.repeat(90);

function escapeHtmlText(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', middot: '\u00b7', copy: '\u00a9',
  ndash: '\u2013', mdash: '\u2014', hellip: '\u2026',
};

/** htmlToVisibleText leaves most named entities encoded; decode them so escaping below is not double. */
function decodeEntities(value: string): string {
  return value.replace(/&(?:#(\d+)|#[xX]([0-9a-fA-F]+)|([a-zA-Z]+));/g, (match, dec, hex, name) => {
    if (name) return NAMED_ENTITIES[name.toLowerCase()] ?? match;
    const code = dec ? parseInt(dec, 10) : parseInt(hex, 16);
    return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : match;
  });
}

/**
 * Inbox-preview excerpt: the first two non-empty lines of the rendered body,
 * whitespace-collapsed and cut on a word boundary. Built only from rendered output
 * (projection/suppression have already run), never from template variables.
 */
function buildPreheaderText(html: string, text: string): string {
  // htmlToVisibleText keeps block line breaks (so "first two lines" is meaningful) and drops
  // <style>/<script>; <head>/<title> text is dropped here. `text` is one collapsed line, so it
  // is only a fallback.
  const visible = htmlToVisibleText(html.replace(/<head\b[\s\S]*?<\/head>/gi, ' ').replace(/<title\b[\s\S]*?<\/title>/gi, ' '));
  const source = visible.trim() ? visible : text;
  const joined = decodeEntities(source)
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .slice(0, 2)
    .join(' ');
  if (joined.length <= PREHEADER_MAX_CHARS) return joined;
  const cut = joined.slice(0, PREHEADER_MAX_CHARS);
  const lastSpace = cut.lastIndexOf(' ');
  return (lastSpace > 0 ? cut.slice(0, lastSpace) : cut).trimEnd();
}

function applyReplyMarkers(
  html: string,
  text: string,
  payload: ReplyMarkerPayload
): { html: string; text: string } {
  const attrs = [
    `data-alga-reply-token="${payload.token}"`,
    payload.ticketId ? `data-alga-ticket-id="${payload.ticketId}"` : null,
    payload.projectId ? `data-alga-project-id="${payload.projectId}"` : null,
    payload.commentId ? `data-alga-comment-id="${payload.commentId}"` : null,
    payload.threadId ? `data-alga-thread-id="${payload.threadId}"` : null
  ]
    .filter(Boolean)
    .join(' ');

  const footerLines = [`[ALGA-REPLY-TOKEN ${payload.token}${payload.ticketId ? ` ticketId=${payload.ticketId}` : ''}${payload.projectId ? ` projectId=${payload.projectId}` : ''}${payload.commentId ? ` commentId=${payload.commentId}` : ''}${payload.threadId ? ` threadId=${payload.threadId}` : ''}]`];

  // Token and boundary carry attributes only: any text in them would become the inbox preview.
  // The token is also in the text part's bottom lines and the outbound Message-ID headers.
  const hiddenToken = `<div ${attrs} style="${HIDDEN_STYLE}"></div>`;
  const hiddenBoundary = `<div data-alga-reply-boundary="true" style="${HIDDEN_STYLE}"></div>`;
  const preheaderText = buildPreheaderText(html, text);
  const hiddenPreheader = preheaderText
    ? `<div data-alga-preheader="true" style="${HIDDEN_STYLE}">${escapeHtmlText(preheaderText)}<span>${PREHEADER_FILLER}</span></div>`
    : '';
  const visibleBanner = `<p style="margin:0 0 12px 0;color:#666;text-transform:uppercase;font-size:12px;letter-spacing:0.08em;">${REPLY_BANNER_TEXT}</p>`;

  const hiddenBlock = `${hiddenPreheader}${hiddenToken}${hiddenBoundary}`;

  // Full documents (wrapEmailLayout): hidden block right after <body …> so it precedes all
  // content, banner just before the last </body> so it stays inside the card document.
  // Fragments: prepend the block, append the banner.
  const bodyOpen = /<body\b[^>]*>/i.exec(html);
  const withHidden = bodyOpen
    ? `${html.slice(0, bodyOpen.index + bodyOpen[0].length)}${hiddenBlock}${html.slice(bodyOpen.index + bodyOpen[0].length)}`
    : `${hiddenBlock}${html}`;
  const bodyCloseIndex = withHidden.toLowerCase().lastIndexOf('</body>');
  const augmentedHtml = bodyCloseIndex >= 0
    ? `${withHidden.slice(0, bodyCloseIndex)}${visibleBanner}${withHidden.slice(bodyCloseIndex)}`
    : `${withHidden}${visibleBanner}`;

  if (payload.ticketId) {
    footerLines.push(`ALGA-TICKET-ID:${payload.ticketId}`);
  }
  if (payload.projectId) {
    footerLines.push(`ALGA-PROJECT-ID:${payload.projectId}`);
  }
  if (payload.commentId) {
    footerLines.push(`ALGA-COMMENT-ID:${payload.commentId}`);
  }
  if (payload.threadId) {
    footerLines.push(`ALGA-THREAD-ID:${payload.threadId}`);
  }

  const augmentedText = `${REPLY_BANNER_TEXT}\n\n${text}\n\n${footerLines.join('\n')}`;

  return {
    html: augmentedHtml,
    text: augmentedText,
  };
}


//
// Template lookup and sending are handled below using DatabaseTemplateProcessor

/**
 * Append an outbound RFC Message-ID to a ticket's `email_metadata.references`.
 *
 * Deliberately writes neither `updated_at` nor `updated_by`: email_metadata is
 * bookkeeping, and bumping `updated_at` here would make the ticket UI credit the
 * previous editor for activity (e.g. a public comment) that this write follows.
 */
export async function appendOutboundMessageIdReference(
  db: TenantDb,
  knex: { raw: (sql: string, bindings?: any[]) => any },
  ticketId: string,
  rfcMessageId: string
): Promise<void> {
  // Raw query to append to the JSONB array safely
  await db.table('tickets')
    .where({ ticket_id: ticketId })
    .update({
      email_metadata: knex.raw(
        `jsonb_set(
          COALESCE(email_metadata, '{}'::jsonb),
          '{references}',
          (COALESCE(email_metadata->'references', '[]'::jsonb) || to_jsonb(?::text))
        )`,
        [rfcMessageId]
      )
    });
}

/**
 * Which delivery-ledger row (if any) a single send claims. A co-managed caller names its own
 * ledger via `params.delivery`; otherwise a managed comment-attachment send claims the comment's
 * row keyed on the `To` recipient alone — Cc/Bcc addresses never claim a comment's delivery.
 * Returns null when the send is not ledgered.
 */
export function resolveDeliveryClaim(
  params: Pick<SendEmailParams, 'to' | 'tenantId' | 'delivery'>,
  managedCommentId: string | undefined,
): { ledger: DeliveryLedger; tenant: string; key: DeliveryKey } | null {
  if (params.delivery) {
    return { ledger: params.delivery.ledger, tenant: params.delivery.ledgerTenant ?? params.tenantId, key: params.delivery.key };
  }
  if (managedCommentId) {
    return { ledger: COMMENT_EMAIL_LEDGER, tenant: params.tenantId, key: { comment_id: managedCommentId, recipient: params.to } };
  }
  return null;
}

function retainSafeSuppliedAttachments(
  attachments: readonly EmailAttachment[],
  policy: TicketEmailAudiencePolicy,
): EmailAttachment[] {
  if (!policy.allowInlineImages || policy.suppressProtectedContent) return [];
  return attachments.filter(attachment => !attachment.cid && !isImageAttachment(attachment));
}

function isImageAttachment(attachment: EmailAttachment): boolean {
  return isImageFile(attachment.filename, attachment.contentType);
}

function retainSafePreparedAttachments(
  attachments: readonly EmailAttachment[],
  policy: TicketEmailAudiencePolicy,
): EmailAttachment[] {
  if (policy.suppressProtectedContent) return [];
  return policy.allowInlineImages ? [...attachments] :
    attachments.filter(attachment => !attachment.cid && !isImageAttachment(attachment));
}

function objectRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

async function redactTicketEmailContext(
  context: Record<string, unknown>,
  policy: TicketEmailAudiencePolicy & { missingImageText: string; protectedContentText: string },
): Promise<Record<string, unknown>> {
  const result = { ...context };
  const sections: Array<[string, Record<string, 'html' | 'text'>]> = [
    ['comment', { content: 'html', html: 'html', text: 'text', plainText: 'text' }],
    ['ticket', { description: 'text', descriptionText: 'text', descriptionHtml: 'html', resolution: 'html' }],
  ];
  for (const [section, fields] of sections) {
    const original = objectRecord(context[section]);
    if (!original) continue;
    const sanitized = { ...original };
    for (const [field, format] of Object.entries(fields)) {
      if (typeof sanitized[field] === 'string') {
        sanitized[field] = (await redactTicketEmailRenderedContent(sanitized[field], format, policy)).value;
      } else if (sanitized[field] !== undefined && sanitized[field] !== null) {
        sanitized[field] = '';
      }
    }
    if (section === 'comment' && (!policy.allowInlineImages || policy.suppressProtectedContent)) {
      sanitized.rawContent = null;
    }
    result[section] = sanitized;
  }
  return result;
}

/** The locale an event email is rendered in; exported so callers can format values to match. */
export async function resolveEventEmailLocale(
  params: Pick<SendEmailParams, 'tenantId' | 'to' | 'locale' | 'recipientUserId' | 'recipientClientId'>,
): Promise<SupportedLocale> {
  if (params.locale) {
    logger.debug('[SendEventEmail] Using explicitly provided locale:', { locale: params.locale });
    return params.locale;
  }

  // Get recipient information for locale resolution
  const baseInfo = params.recipientUserId
    ? { email: params.to, userId: params.recipientUserId }
    : await getUserInfoForEmail(params.tenantId, params.to) || { email: params.to };

  // Merge in clientId if provided (for contacts without user accounts yet)
  const recipientInfo = {
    ...baseInfo,
    ...(params.recipientClientId && { clientId: params.recipientClientId })
  };

  const recipientLocale = await resolveEmailLocale(params.tenantId, recipientInfo);
  logger.debug('[SendEventEmail] Resolved recipient locale:', {
    locale: recipientLocale,
    email: params.to,
    userId: recipientInfo.userId,
    userType: recipientInfo.userType,
    clientId: recipientInfo.clientId
  });
  return recipientLocale;
}

export async function sendEventEmail(params: SendEmailParams): Promise<void> {
  try {
    let sponsorRedactions: readonly string[] | null = null;
    if (params.coManagedRecipient) {
      const provider = await coManagedDeliverySeam.resolve(params.coManagedRecipient.tenant);
      const current = provider?.reauthorizeCommentRecipient
        ? await provider.reauthorizeCommentRecipient(params.coManagedRecipient)
        : null;
      if (!current?.email) return;
      params = { ...params, to: current.email, recipientUserId: current.principalId };
      sponsorRedactions = current.redactedFields ?? [];
      params = { ...params, context: projectSponsorEmailContext(params.context, sponsorRedactions) };
      const projectedTicket = params.context.ticket as Record<string, unknown> | undefined;
      if (isTicketCommentTemplate(params.template) && projectedTicket?.title) params = { ...params, subject: `New Comment on Ticket: ${projectedTicket.title}` };
    }
    logger.info('[SendEventEmail] 🚀 NEW EMAIL PROVIDER MANAGER VERSION - Preparing to send email:', {
      to: params.to,
      subject: params.subject,
      tenantId: params.tenantId,
      template: params.template,
      contextKeys: Object.keys(params.context),
      explicitLocale: params.locale
    });

    // Resolve recipient locale for language-aware email templates
    const recipientLocale = await resolveEventEmailLocale(params);

    // Get the template content using tenant-aware connection
    const knex = await getConnection(params.tenantId);
    logger.debug('[SendEventEmail] Database connection established:', {
      tenantId: params.tenantId,
      database: knex.client.config.connection.database
    });
    const db = tenantDb(knex, params.tenantId);

    let templateContent;
    let emailSubject = params.subject;
    let templateSource = 'system';

    try {
      // The tenant's own template under this name, else the stock one.
      const found = await lookupEmailTemplate(db, params.template, recipientLocale);
      if (!found) {
        throw new Error(`Template not found: ${params.template}`);
      }

      logger.debug('[SendEventEmail] Found template:', {
        source: found.source,
        templateId: found.template.id,
        templateName: found.template.name,
        languageCode: found.template.language_code,
        htmlContentLength: found.template.html_content?.length,
        subject: found.template.subject
      });
      templateContent = found.template.html_content;
      emailSubject = found.template.subject || params.subject;
      templateSource = found.source;
    } catch (error) {
      logger.error('[SendEventEmail] Error during template lookup:', {
        error,
        tenantId: params.tenantId,
        template: params.template,
        locale: recipientLocale,
        errorMessage: error instanceof Error ? error.message : 'Unknown error'
      });
      throw new Error(`Failed to lookup email template: ${params.template}`);
    }

    if (!templateContent) {
      throw new Error(`No template content found for: ${params.template}`);
    }

    warnAboutVariablesHiddenFromClients(params, `${emailSubject}\n${templateContent}`, templateSource);

    logger.debug('[SendEventEmail] Using template:', {
      template: params.template,
      source: templateSource,
      contentLength: templateContent.length,
      subject: emailSubject
    });

    // Build template content below and send via TenantEmailService

    // Use Handlebars to compile and render the template with context
    const htmlTemplate = Handlebars.compile(templateContent);
    // Subject and plain-text fall-back are NOT HTML — compile with noEscape so
    // interpolated values like a ticket/task title containing `"` render
    // literally instead of as `&quot;`. Handlebars' default HTML-escape is
    // correct for the HTML body only.
    const subjectTemplate = Handlebars.compile(emailSubject, { noEscape: true });

    const attachmentCommentId = (isTicketCommentTemplate(params.template) ||
      params.template === 'ticket-board-client-reply-unassigned')
      ? params.commentSource?.commentId || params.replyContext?.commentId : undefined;
    const attachmentTicketId = params.commentSource?.ticketId || params.replyContext?.ticketId;
    const hasRichTextSource = Boolean(
      (attachmentCommentId && attachmentTicketId) || params.ticketDescriptionSource || params.ticketResolutionSource,
    );
    const ticketContext = objectRecord(params.context.ticket);
    const commentContext = objectRecord(params.context.comment);
    const hasRichTextContext = Boolean(
      commentContext && ['content', 'html', 'text', 'plainText', 'rawContent'].some(key => key in commentContext) ||
      ticketContext && ['description', 'descriptionText', 'descriptionHtml', 'resolution'].some(key => key in ticketContext),
    );
    const needsRichTextPolicy = hasRichTextSource || (params.mailClass === 'ticket' && Boolean(
      hasRichTextContext || (isTicketCommentTemplate(params.template) && params.attachments?.length),
    ));
    const recipients = needsRichTextPolicy ? messageRecipients(params.to, params.cc, params.bcc) : [];
    const destinationTicketId = params.replyContext?.ticketId || params.entityId;
    const bundleSource = params.commentSource ||
      (params.ticketResolutionSource && params.ticketResolutionSource.ticketId !== destinationTicketId
        ? params.ticketResolutionSource : undefined);
    let sharedDocumentAccess = true;
    if (bundleSource) {
      if (!destinationTicketId) throw new Error('A bundled ticket email requires a destination ticket');
      // Bundling shares public updates, not document permissions. Recheck the
      // destination and source on every retry before preparing source files.
      const child = destinationTicketId && await db.table('tickets').where({
        ticket_id: destinationTicketId, master_ticket_id: bundleSource.ticketId,
      }).first();
      if (!child || !await isPublicAttachmentComment(knex, params.tenantId, bundleSource.commentId, bundleSource.ticketId)) return;
      const destinationAccess = await Promise.all(recipients.map(recipient =>
        recipientCanReceiveCommentFiles(knex, params.tenantId, destinationTicketId, recipient)));
      if (!destinationAccess[0]) return;
      sharedDocumentAccess = destinationAccess.every(Boolean);

      const mirror = await db.table('ticket_bundle_mirrors').where({
        source_comment_id: bundleSource.commentId, child_ticket_id: destinationTicketId,
      }).first();
      if (mirror && !await isPublicAttachmentComment(knex, params.tenantId, mirror.child_comment_id, destinationTicketId)) return;
      if (params.commentSource) {
        if (params.replyContext?.commentId && params.replyContext.commentId !== mirror?.child_comment_id) return;
        // Link-only bundles have no child comment; replies still target the child.
        params = { ...params, replyContext: { ...params.replyContext, commentId: mirror?.child_comment_id } };
      }
    }
    let managedCommentDelivery = false;
    let attachmentDownloadText = '';
    let contentPolicy: (TicketEmailAudiencePolicy & {
      missingImageText: string; protectedContentText: string; unsupportedContentText: string;
    }) | undefined;
    let initialAudience: TicketEmailAudiencePolicy | undefined;
    const audienceTicketIds = [
      attachmentTicketId, params.ticketDescriptionSource?.ticketId,
      params.ticketResolutionSource?.ticketId, destinationTicketId,
    ].filter((ticketId): ticketId is string => Boolean(ticketId));
    if (needsRichTextPolicy) {
      const { getServerTranslation } = await import('@alga-psa/ui/lib/i18n/serverOnly');
      const { t } = await getServerTranslation(recipientLocale, 'features/tickets');
      initialAudience = await resolveTicketEmailAudience(knex, params.tenantId, audienceTicketIds, recipients);
      contentPolicy = {
        ...(hasRichTextSource ? initialAudience : { allowInlineImages: false, suppressProtectedContent: true }),
        missingImageText: t('emailRichText.imageNotIncluded', { defaultValue: '[Image not included]' }),
        protectedContentText: t('emailRichText.protectedContentNotIncluded', { defaultValue: '[Protected content not included]' }),
        unsupportedContentText: t('emailRichText.unsupportedContent', { defaultValue: '[Unsupported content]' }),
      };
      const suppliedAttachments = retainSafeSuppliedAttachments(params.attachments ?? [], contentPolicy);
      if (suppliedAttachments.length !== (params.attachments?.length ?? 0)) {
        logger.info('[TicketEmail] Unverified supplied attachments were not included', {
          tenantId: params.tenantId, ticketId: destinationTicketId,
        });
      }
      params = { ...params, attachments: suppliedAttachments };
    }
    if (hasRichTextSource && contentPolicy) {
      const service = TenantEmailService.getInstance(params.tenantId);
      const capabilities = await service.getAttachmentCapabilities();
      const common = {
        db: knex,
        tenant: params.tenantId,
        recipients,
        capabilities,
        sharedDocumentAccess,
        // LEVERAGE: pattern tenant-link-context — recipient surface is not known here.
        baseUrl: process.env.NEXTAUTH_URL || process.env.NEXT_PUBLIC_APP_URL || '',
        ...contentPolicy,
      };

      if (attachmentCommentId && attachmentTicketId) {
        const sponsor = params.coManagedRecipient;
        const authorizedSponsorRecipient = sponsor &&
          sponsor.ticketId === attachmentTicketId && sponsor.commentId === attachmentCommentId
          ? recipients[0] : undefined;
        const prepared = await prepareTicketCommentRichTextEmail({
          ...common,
          ticketId: attachmentTicketId,
          commentId: attachmentCommentId,
          audience: params.commentSource ? 'public' : 'authorized',
          authorizedSponsorRecipient,
        });
        if (!prepared) return;
        managedCommentDelivery = prepared.managed;
        if (prepared.downloadLinks.length && !contentPolicy.suppressProtectedContent) {
          attachmentDownloadText = '\nDownload attachments within one hour (verify the recipient email; no portal account required):\n' + prepared.downloadLinks.join('\n');
        }
        params = { ...params, attachments: [
          ...(params.attachments ?? []), ...retainSafePreparedAttachments(prepared.attachments, contentPolicy),
        ], context: {
          ...params.context,
          comment: { ...(params.context.comment as Record<string, unknown> || {}),
            content: prepared.html, html: prepared.html, text: prepared.text, plainText: prepared.text,
            rawContent: prepared.rawContent },
        } };
      }

      if (params.ticketDescriptionSource) {
        const prepared = await prepareTicketDescriptionRichTextEmail({
          ...common, ...params.ticketDescriptionSource, audience: 'authorized',
        });
        params = { ...params, attachments: [
          ...(params.attachments ?? []), ...retainSafePreparedAttachments(prepared?.attachments ?? [], contentPolicy),
        ], context: {
          ...params.context,
          ticket: { ...(params.context.ticket as Record<string, unknown> || {}),
            description: prepared?.text ?? '', descriptionText: prepared?.text ?? '', descriptionHtml: prepared?.html ?? '' },
        } };
      }

      if (params.ticketResolutionSource) {
        const prepared = await prepareTicketCommentRichTextEmail({
          ...common, ...params.ticketResolutionSource, requireResolution: true, imageOnly: true,
        });
        params = { ...params, attachments: [
          ...(params.attachments ?? []), ...retainSafePreparedAttachments(prepared?.attachments ?? [], contentPolicy),
        ], context: {
          ...params.context,
          ticket: { ...(params.context.ticket as Record<string, unknown> || {}), resolution: prepared?.html ?? '' },
        } };
      }
    }

    // Attachment preparation reconstructs persisted content and download links. Reauthorize and
    // reproject after reconstruction so neither queued content nor those derived links bypass policy.
    if (params.coManagedRecipient) {
      const provider = await coManagedDeliverySeam.resolve(params.coManagedRecipient.tenant);
      const current = provider?.reauthorizeCommentRecipient
        ? await provider.reauthorizeCommentRecipient(params.coManagedRecipient)
        : null;
      if (!current?.email) return;
      if (current.email.trim().toLowerCase() !== params.to.trim().toLowerCase()) {
        throw new EmailProviderError('Sponsor recipient changed while preparing the email; retry authorization.',
          'unknown', 'unknown', true, 'SPONSOR_RECIPIENT_CHANGED', { definitelyNotSent: true });
      }
      params = { ...params, to: current.email, recipientUserId: current.principalId };
      sponsorRedactions = current.redactedFields ?? [];
      params = { ...params, context: projectSponsorEmailContext(params.context, sponsorRedactions) };
      const projectedTicket = params.context.ticket as Record<string, unknown> | undefined;
      if (isTicketCommentTemplate(params.template) && projectedTicket?.title) params = { ...params, subject: `New Comment on Ticket: ${projectedTicket.title}` };
      if (projectCoManagedNotificationSnapshot(sponsorRedactions, { commentContent: '', commentPreview: '' }).conversationSuppressed) {
        params = { ...params, attachments: [], context: { ...params.context, comment: { content: '', html: '', text: '', plainText: '', rawContent: null, author: 'A team member' } } };
        attachmentDownloadText = '';
      }
    }

    if (hasRichTextSource && initialAudience) {
      const currentAudience = await resolveTicketEmailAudience(knex, params.tenantId, audienceTicketIds, recipients);
      if (currentAudience.allowInlineImages !== initialAudience.allowInlineImages ||
        currentAudience.suppressProtectedContent !== initialAudience.suppressProtectedContent) {
        throw new EmailProviderError('Ticket email audience changed while preparing the message; retry authorization.',
          'unknown', 'unknown', true, 'TICKET_EMAIL_AUDIENCE_CHANGED', { definitelyNotSent: true });
      }
    }
    if (contentPolicy) params = { ...params, context: await redactTicketEmailContext(params.context, contentPolicy) };
    let html = htmlTemplate(params.context);
    let subject = subjectTemplate(params.context).replace(/[\r\n]+/g, ' ').trim();
    if (params.coManagedRecipient && isTicketCommentTemplate(params.template)) {
      const title = (params.context.ticket as Record<string, unknown> | undefined)?.title;
      subject = `New Comment on Ticket: ${typeof title === 'string' ? title : 'Shared ticket'}`;
    }

    // For ticket emails, prepend a stable [Ticket #N] token (idempotent) so all
    // event types present consistently and clients have a subject grouping signal.
    if (params.replyContext?.ticketId) {
      const ticketNumber = (params.context as { ticket?: { id?: unknown } } | undefined)?.ticket?.id;
      subject = normalizeTicketSubject(subject, ticketNumber);
    }

    logger.debug('[SendEventEmail] Template rendered with Handlebars:', {
      originalContentLength: templateContent.length,
      finalContentLength: html.length,
      originalSubject: emailSubject,
      finalSubject: subject,
      contextKeys: Object.keys(params.context)
    });

    // Plain-text fall-back: strip tags AND decode common HTML entities so
    // literal characters like `"` and `&` don't leak through as `&quot;` /
    // `&amp;` in clients that show the text/plain alternative. Block and table-cell
    // boundaries become spaces first so adjacent cells (an HTML table description)
    // do not run together ("HostServer01StateDOWN").
    // LEVERAGE: pattern html-to-text — same block-break set as htmlToVisibleText (shared/lib/email/replyParser.ts) plus td/th; one shared HTML-to-text helper would serve both.
    let text = html
      .replace(/<(?:br|\/p|\/div|\/li|\/tr|\/td|\/th|\/h[1-6]|\/blockquote|\/table)\b[^>]*>/gi, ' ')
      .replace(/<[^>]*>/g, '')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&#x27;/g, "'")
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/\s+/g, ' ')
      .trim();

    text += attachmentDownloadText;

    let replyPayload: ReplyMarkerPayload | null = null;
    // `issueReplyToken` is an sendEventEmail-only option; it never reaches the email service.
    const { issueReplyToken, ...replyContextForService } = params.replyContext ?? {};
    let effectiveReplyContext = params.replyContext ? replyContextForService : undefined;
    if (issueReplyToken !== false && (params.replyContext?.ticketId || params.replyContext?.projectId)) {
      replyPayload = {
        token: params.replyContext.conversationToken || randomUUID(),
        ticketId: params.replyContext.ticketId,
        projectId: params.replyContext.projectId,
        commentId: params.replyContext.commentId,
        threadId: params.replyContext.threadId,
        extraMetadata: params.replyContext.tokenMetadata,
      };
      effectiveReplyContext = {
        ...replyContextForService,
        conversationToken: replyPayload.token,
      };

      const augmented = applyReplyMarkers(html, text, replyPayload);
      html = augmented.html;
      text = augmented.text;
    }

    // The body is final here (template, projection and reply markers all applied),
    // so this is where an inline part nothing displays can be told apart.
    const attachments = retainReferencedInlineAttachments(html, params.attachments);
    if (attachments !== params.attachments) {
      logger.info('[SendEventEmail] Dropped inline attachments the rendered body does not reference', {
        tenantId: params.tenantId,
        template: params.template,
        templateSource,
        dropped: (params.attachments?.length ?? 0) - (attachments?.length ?? 0),
      });
    }

    // Send via TenantEmailService (handles tenant provider and EE fallback)
    const service = TenantEmailService.getInstance(params.tenantId);
    const processor = new StaticTemplateProcessor(subject, html, text);
    // One claim protocol, two ledgers: base's comment-attachment ledger, or the ledger a co-managed
    // caller named in `params.delivery`.
    const claim = resolveDeliveryClaim(params, managedCommentDelivery ? attachmentCommentId : undefined);
    const ledgered = claim !== null;
    const finishLedger = (state: DeliveryFinishState, outcome?: { error?: string; errorCode?: string }) =>
      finishDelivery(knex, claim!.ledger, claim!.tenant, claim!.key, state, outcome);
    if (claim && !await claimDelivery(knex, claim.ledger, claim.tenant, claim.key, params.delivery?.extra)) {
      const delivery = await readDelivery<{ state?: string }>(knex, claim.ledger, claim.tenant, claim.key);
      if (delivery?.state === 'sent') return;
      throw new EmailProviderError('Comment email has an unresolved provider outcome; reconcile before retrying.',
        'unknown', 'unknown', false, 'COMMENT_DELIVERY_RECONCILIATION_REQUIRED', { requiresReconciliation: true });
    }
    const result = await service.sendEmail({
      mailClass: params.mailClass,
      boardId: params.boardId,
      senderId: params.senderId,
      // Sponsor deliveries must return through EventEmailRetryQueue (or routing recovery)
      // so persisted rendered messages cannot bypass current authorization on rate-limit retry.
      revalidateCommentOnRetry: needsRichTextPolicy || Boolean(params.coManagedRecipient) || Boolean(params.coManagedRouting),
      to: params.to,
      ...(params.cc?.length ? { cc: params.cc } : {}),
      ...(params.bcc?.length ? { bcc: params.bcc } : {}),
      tenantId: params.tenantId,
      entityType: params.entityType,
      entityId: params.entityId,
      contactId: params.contactId,
      notificationSubtypeId: params.notificationSubtypeId,
      replyContext: effectiveReplyContext,
      templateProcessor: processor,
      // RFC 3834: mark event-driven notifications as auto-generated so compliant
      // recipient systems do not auto-reply (caller-supplied headers win on conflict).
      headers: { ...AUTO_GENERATED_MAIL_HEADERS, ...params.headers },
      attachments,
      providerId: params.providerId,
      from: params.from,
      userId: params.recipientUserId  // For rate limiting
    }).catch(async (error: unknown) => {
      if (!ledgered) throw error;
      const providerError = error as { message?: string; errorCode?: string; metadata?: Record<string, unknown>; isRetryable?: boolean };
      const notSent = providerError.metadata?.definitelyNotSent === true;
      await finishLedger(notSent ? 'failed' : 'sending', {
        error: providerError.message || 'Email service failed with an unknown outcome', errorCode: providerError.errorCode || 'OUTCOME_UNKNOWN',
      });
      throw new EmailProviderError(providerError.message || 'Email delivery requires reconciliation', 'unknown', 'unknown',
        notSent && providerError.isRetryable === true, providerError.errorCode || 'OUTCOME_UNKNOWN',
        { ...providerError.metadata, requiresReconciliation: !notSent });
    });

    if (ledgered) {
      if (result.success && !result.queued) {
        // Record success before ancillary reply-token/log writes can fail.
        await finishLedger('sent');
      } else if (result.metadata?.definitelyNotSent === true ||
        Number(result.metadata?.status) === 429) {
        await finishLedger('failed', { error: result.error, errorCode: String(result.metadata?.errorCode || 'NOT_SENT') });
      } else {
        await finishLedger('sending', { error: result.error || 'Provider outcome is unknown', errorCode: String(result.metadata?.errorCode || 'OUTCOME_UNKNOWN') });
      }
    }

    if (!result.success) {
      // If email delivery is intentionally disabled/unconfigured, treat as an informational skip (common in dev/test).
      if (isEmailServiceDisabledErrorMessage(result.error)) {
        logger.info('[SendEventEmail] Email skipped (service disabled or not configured):', {
          to: params.to,
          subject,
          tenantId: params.tenantId,
          template: params.template,
          providerId: params.providerId
        });
        return;
      }

      const providerId = result.providerId || params.providerId || 'unknown';
      const providerType = result.providerType || 'unknown';
      const isRetryable = result.metadata?.retryable === true && (!ledgered ||
        result.metadata?.definitelyNotSent === true || Number(result.metadata?.status) === 429);
      const errorCode = typeof result.metadata?.errorCode === 'string' ? result.metadata.errorCode : undefined;

      throw new EmailProviderError(
        `Failed to send email: ${result.error || 'Unknown error'}`,
        providerId,
        providerType,
        isRetryable,
        errorCode,
        result.metadata
      );
    }

    if (replyPayload) {
      await persistReplyToken(knex, params.tenantId, replyPayload, {
        template: params.template,
        subject,
        recipient: params.to,
      }, getReplyTokenExpiry());
    }

    // Store the outbound RFC Message-ID in the ticket's email_metadata references.
    // This is the accumulating thread chain that applyTicketThreadHeaders reads to
    // build In-Reply-To/References on the NEXT email, and that inbound matching falls
    // back to. Use the RFC id (the on-wire Message-ID), not the provider's own id.
    const outboundRfcMessageId = result.rfcMessageId ?? result.messageId;
    if (result.success && outboundRfcMessageId && params.replyContext?.ticketId) {
      try {
        await appendOutboundMessageIdReference(db, knex, params.replyContext.ticketId, outboundRfcMessageId);

        logger.debug('[SendEventEmail] Linked outbound Message-ID to ticket:', {
          ticketId: params.replyContext.ticketId,
          messageId: outboundRfcMessageId
        });
      } catch (error) {
        logger.warn('[SendEventEmail] Failed to link outbound Message-ID to ticket:', {
          error: error instanceof Error ? error.message : 'Unknown error',
          ticketId: params.replyContext.ticketId,
          messageId: result.messageId
        });
      }
    }

    logger.info('[SendEventEmail] Email sent successfully via TenantEmailService:', {
      to: params.to,
      subject: subject,
      tenantId: params.tenantId,
      template: params.template
    });
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    if (isEmailServiceDisabledErrorMessage(errorMessage)) {
      logger.info('[SendEventEmail] Email skipped (service disabled or not configured):', {
        to: params.to,
        subject: params.subject,
        tenantId: params.tenantId,
        template: params.template,
        providerId: params.providerId
      });
      return;
    }

    // EmailProviderError stores its provider code in errorCode (not code) and
    // carries provider status/request-id on metadata. Log them explicitly so
    // the logger does not depend on serializing the raw error's non-enumerable
    // provider-specific properties.
    const { errorCode, status: providerStatus, requestId } = extractProviderErrorLogFields(error);

    logger.error('[SendEventEmail] Failed to publish email event:', {
      error,
      to: params.to,
      subject: params.subject,
      tenantId: params.tenantId,
      template: params.template,
      errorMessage,
      errorCode,
      status: providerStatus,
      requestId,
      errorStack: error instanceof Error ? error.stack : undefined
    });
    throw error;
  }
}
