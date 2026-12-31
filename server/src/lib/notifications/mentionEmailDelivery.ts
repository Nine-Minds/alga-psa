import type { Knex } from 'knex';
import type { OutboundMailClass } from '@alga-psa/types';
import logger from '@alga-psa/core/logger';
import { tenantDb } from '@alga-psa/db';
import { formatBlockNoteContent } from '@alga-psa/formatting/blocknoteUtils';
import type { SupportedLocale } from '@alga-psa/core/i18n/config';
import { sendEventEmail, type SendEmailParams } from './sendEventEmail';
import { EventEmailRetryQueue } from './EventEmailRetryQueue';
import { readNotificationGate } from '@alga-psa/notifications/lib/ticketEmailNotificationGate';
import { resolveInternalUserEmailLocales } from '@alga-psa/notifications/notifications/emailLocaleResolver';
import { optionalEmailData } from './optionalEmailData';
import { rewriteTicketImagesToCid } from '../eventBus/subscribers/ticketCommentInlineImageEmail';
import {
  recipientRendering,
  resolveTicketNotificationRecipients,
  selectAudienceContent,
  type AudienceSource,
  type TicketNotificationRecipient,
} from '@alga-psa/shared/lib/notificationAudience';

const USER_MENTION_SUBTYPE = 'user-mentioned';
const USER_MENTION_TEMPLATE = 'user-mentioned';

export interface MentionEmailContext {
  authorName: string;
  entityType: string;
  entityName: string;
  /** Ticket title for a ticket, project name for a task; omitted for documents. */
  contextName?: string;
  /** The stored comment (BlockNote JSON or legacy text); the email quotes it in full. Omitted for documents. */
  commentContent?: unknown;
  url: string;
  mailClass: OutboundMailClass;
  entityId?: string;
  boardId?: string;
  /** The ticket and comment audience a ticket mention quotes. Omitted for task and document mentions. */
  ticketAudience?: { ticketId: string; audience: AudienceSource };
}

/** A mentioned user who can be mailed: an active internal user with an address. */
export interface MentionEmailRecipient {
  email: string;
  recipient: TicketNotificationRecipient;
  locale: SupportedLocale;
}

/** What became of one mention email. `skipped` is a deliberate non-send; `failed` was logged. */
export type MentionEmailOutcome = 'sent' | 'queued' | 'skipped' | 'failed';

/**
 * The per-recipient inputs of one mention fan-out, resolved once for the whole set.
 * `forUser` returns null for a user who cannot be mailed or has the email switched off.
 */
export interface MentionRecipientBatch {
  subtypeId?: number;
  forUser(userId: string): MentionEmailRecipient | null;
}

/** The comment rendered for email, when the caller already rendered it for every recipient. */
export interface MentionEmailComment {
  html: string;
  text: string;
  attachments: Awaited<ReturnType<typeof rewriteTicketImagesToCid>>['attachments'];
}

const NOBODY: MentionRecipientBatch = { forUser: () => null };

/**
 * Resolves the per-recipient inputs of a mention fan-out (user row, seat boundary,
 * email preference and locale) with one read each for the whole recipient set.
 * Pass individually mentioned users only (`individualMentionIds`): `@everyone` is in-app only.
 */
export async function prefetchMentionRecipients(
  knex: Knex,
  tenantId: string,
  userIds: readonly string[],
  ticketId?: string,
  subtypeName = USER_MENTION_SUBTYPE,
): Promise<MentionRecipientBatch> {
  const ids = [...new Set(userIds)];
  const users: Array<{ user_id: string; email: string | null; user_type: string | null }> = ids.length
    ? await tenantDb(knex, tenantId).table('users')
      .whereIn('user_id', ids).where({ is_inactive: false })
      .select('user_id', 'email', 'user_type')
    : [];
  const mailable = users.filter((user): user is typeof user & { email: string } =>
    Boolean(user.email) && user.user_type === 'internal');
  if (!mailable.length) {
    return NOBODY;
  }
  const mailableIds = mailable.map(user => user.user_id);
  const [recipients, locales, gate] = await Promise.all([
    resolveTicketNotificationRecipients(knex, tenantId, { ticketId }, mailableIds.map(userId => ({ userId }))),
    resolveInternalUserEmailLocales(knex, tenantId, mailableIds),
    readNotificationGate(knex, tenantId, subtypeName),
  ]);
  if (gate.kind !== 'allowed') {
    const details = { tenantId, subtypeName, reason: gate.kind };
    if (gate.kind === 'subtype-missing') logger.warn('[MentionEmail] Notification subtype not found; skipping mention emails', details);
    else logger.info('[MentionEmail] Mention emails are disabled for tenant', details);
    return NOBODY;
  }
  // LEVERAGE: pattern user-email-opt-out — batch form of the single-user preference reads in
  // sendTicketEmailMessage (ticketEmailSubscriber) and resolveRecipientEmailNotificationBlock.
  const preferences: Array<{ user_id: string; is_enabled: boolean }> = await tenantDb(knex, tenantId)
    .table('user_notification_preferences')
    .where({ subtype_id: gate.subtype.id }).whereIn('user_id', mailableIds)
    .select('user_id', 'is_enabled');
  const optedOut = new Set(preferences.filter(row => !row.is_enabled).map(row => row.user_id));
  const byId = new Map(mailable.map((user, index): [string, MentionEmailRecipient] => [user.user_id, {
    email: user.email,
    recipient: recipients[index],
    locale: locales.get(user.user_id)!,
  }]));
  return {
    subtypeId: gate.subtype.id,
    forUser: userId => optedOut.has(userId) ? null : byId.get(userId) ?? null,
  };
}

/**
 * Deferred `prefetchMentionRecipients`: runs once, on the first email send that needs it,
 * so a lookup failure surfaces as that email's failure rather than blocking the in-app channel.
 */
export function lazyMentionRecipients(
  knex: Knex,
  tenantId: string,
  userIds: readonly string[],
  ticketId?: string,
): () => Promise<MentionRecipientBatch> {
  let batch: Promise<MentionRecipientBatch> | undefined;
  return () => (batch ??= prefetchMentionRecipients(knex, tenantId, userIds, ticketId));
}

/**
 * Sends one @-mention email, best-effort: it never throws. A retryable provider error goes to
 * `EventEmailRetryQueue`; any other failure is logged, so the event that caused it is unaffected.
 */
export async function deliverUserMentionEmail(
  knex: Knex,
  tenantId: string,
  userId: string,
  input: MentionEmailContext,
  batch: MentionRecipientBatch,
  renderedComment?: MentionEmailComment,
): Promise<MentionEmailOutcome> {
  let params: SendEmailParams | null = null;
  try {
    params = await buildMentionEmail(knex, tenantId, userId, input, batch, renderedComment);
    if (!params) return 'skipped';
    await sendEventEmail(params);
    return 'sent';
  } catch (error) {
    return handleMentionEmailFailure(error, params, { tenantId, userId, entityType: input.entityType, entityId: input.entityId });
  }
}

/**
 * Named conversations use the same recipient, template and transport pipeline. The caller owns
 * retries, so no rendered message can outlive the access check in either email retry queue.
 */
export async function sendConversationNotificationEmail(
  db: Knex,
  tenant: string,
  userId: string,
  context: MentionEmailContext,
  batch: MentionRecipientBatch,
  comment: MentionEmailComment,
  /** The ticket fields the comment template shows, or null for a mention. */
  ticket: ({ id: string; title: string } & Record<string, unknown>) | null,
  delivery: NonNullable<SendEmailParams['delivery']>,
  authorizeDelivery: () => Promise<boolean>,
): Promise<void> {
  const params = await buildMentionEmail(db, tenant, userId, context, batch, comment);
  if (!params) return;
  const message = ticket ? {
    ...params,
    template: 'ticket-comment-added',
    subject: ticket.title,
    context: {
      ticket: { ...ticket, url: context.url },
      comment: { author: context.authorName, content: comment.html, contentHtml: comment.html },
    },
  } : params;
  // The base email service also infers native ticket reply threading from
  // entityType/entityId. Associate this delivery with the named message instead.
  await sendEventEmail({ ...message, entityType: 'conversation_message',
    entityId: String(delivery.key.comment_id), delivery }, { authorizeDelivery });
}

const MENTION_EMAIL_CONCURRENCY = 5;

/** Mails one comment's mentioned users a few at a time; one failure never stops the others. */
export async function deliverUserMentionEmails(
  knex: Knex,
  tenantId: string,
  userIds: readonly string[],
  input: MentionEmailContext,
  batch: MentionRecipientBatch,
  renderedComment: MentionEmailComment,
): Promise<void> {
  for (let offset = 0; offset < userIds.length; offset += MENTION_EMAIL_CONCURRENCY) {
    await Promise.allSettled(userIds.slice(offset, offset + MENTION_EMAIL_CONCURRENCY).map((userId) =>
      deliverUserMentionEmail(knex, tenantId, userId, input, batch, renderedComment)));
  }
}

// LEVERAGE: pattern event-email-provider-failure — same retry/skip decision as the catch in
// sendTicketEmailMessage (ticketEmailSubscriber), except that nothing is rethrown here.
async function handleMentionEmailFailure(
  error: unknown,
  params: SendEmailParams | null,
  details: Record<string, unknown>,
): Promise<MentionEmailOutcome> {
  const providerError = error as { name?: string; isRetryable?: unknown; metadata?: { retryAfterMs?: unknown } } | null | undefined;
  const isProviderError = providerError?.name === 'EmailProviderError';
  const context = { ...details, error: error instanceof Error ? error.message : 'Unknown error' };

  if (isProviderError && providerError?.isRetryable === false) {
    logger.warn('[MentionEmail] Non-retryable email send failure; skipping', context);
    return 'failed';
  }
  if (params && isProviderError && providerError?.isRetryable === true) {
    try {
      const queue = EventEmailRetryQueue.getInstance();
      if (queue.isReady()) {
        const retryAfterMs = providerError.metadata?.retryAfterMs;
        await queue.enqueue(params, { retryAfterMs: typeof retryAfterMs === 'number' ? retryAfterMs : undefined });
        logger.warn('[MentionEmail] Retryable email send failure queued for delayed retry', context);
        return 'queued';
      }
    } catch (enqueueError) {
      logger.error('[MentionEmail] Could not queue mention email for retry', { ...context, enqueueError });
      return 'failed';
    }
  }
  logger.error('[MentionEmail] Mention email failed', context);
  return 'failed';
}

/** The mention message for one user, or null when they must not be mailed. */
async function buildMentionEmail(
  knex: Knex,
  tenantId: string,
  userId: string,
  input: MentionEmailContext,
  batch: MentionRecipientBatch,
  renderedComment?: MentionEmailComment,
): Promise<SendEmailParams | null> {
  const target = batch.forUser(userId);
  if (!target) return null;

  // Same recipient boundary as the in-app mention: a seat technician is mailed only about an
  // in-scope ticket whose comment audience admits them, and never for task or document mentions.
  const admission = await selectAudienceContent(
    target.recipient, input.ticketAudience ? [{ audience: input.ticketAudience.audience }] : undefined);
  if (!admission.admitted || recipientRendering(target.recipient, 'msp') !== 'msp') return null;

  const isTicket = input.entityType === 'ticket';
  const comment = renderedComment
    ?? await renderMentionComment(knex, tenantId, input.commentContent, isTicket ? input.ticketAudience?.ticketId : undefined);

  return {
    mailClass: input.mailClass,
    boardId: input.boardId,
    tenantId,
    to: target.email,
    locale: target.locale,
    // Fallback only: the stored template's localized subject takes precedence.
    subject: `${input.authorName} mentioned you in ${input.entityName}`,
    template: USER_MENTION_TEMPLATE,
    context: {
      mention: {
        author: input.authorName,
        entityName: input.entityName,
        contextName: input.contextName ?? '',
        isTicket,
        isTask: input.entityType === 'task comment',
        isDocument: input.entityType === 'document',
        commentText: comment.text,
        url: input.url,
      },
      comment: { content: comment.html, contentHtml: comment.html },
    },
    attachments: comment.attachments,
    entityType: input.entityType,
    entityId: input.entityId,
    recipientUserId: userId,
    notificationSubtypeId: batch.subtypeId,
  };
}

/** Renders a stored comment for the mention email; a ticket comment's inline images become CID attachments. */
export async function renderMentionComment(
  knex: Knex,
  tenantId: string,
  commentContent: unknown,
  ticketId?: string,
): Promise<MentionEmailComment> {
  const { html, text } = formatBlockNoteContent(commentContent);
  if (!ticketId || !html) return { html, text, attachments: [] };
  // Same inline-image handling as the ticket comment email; without it the comment still goes out.
  const rewrite = await optionalEmailData(
    'the mention comment inline images',
    { html, attachments: [], outcomes: [] },
    () => rewriteTicketImagesToCid({ db: knex, tenantId, ticketId, html, cidScope: 'comment' }),
    { tenantId, ticketId },
  );
  return { html: rewrite.html, text, attachments: rewrite.attachments };
}
