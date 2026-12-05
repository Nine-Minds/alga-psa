import type { Knex } from 'knex';
import type { OutboundMailClass } from '@alga-psa/types';
import { tenantDb } from '@alga-psa/db';
import { formatBlockNoteContent } from '@alga-psa/formatting/blocknoteUtils';
import type { SupportedLocale } from '@alga-psa/core/i18n/config';
import { sendEventEmail } from './sendEventEmail';
import { createEmailNotificationPreferenceResolver, type EmailPreferenceResolver } from './emailNotificationPreferences';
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
  ticketEmailEventId?: string;
  /** The ticket and comment audience a ticket mention quotes. Omitted for task and document mentions. */
  ticketAudience?: { ticketId: string; audience: AudienceSource };
}

/** A mentioned user who can be mailed: an active internal user with an address. */
export interface MentionEmailRecipient {
  email: string;
  recipient: TicketNotificationRecipient;
  locale: SupportedLocale;
}

/**
 * The per-recipient inputs of one mention fan-out, resolved once for the whole set.
 * `forUser` returns null for a user who cannot be mailed.
 */
export interface MentionRecipientBatch {
  preference: EmailPreferenceResolver;
  forUser(userId: string): MentionEmailRecipient | null;
}

/** The comment rendered for email, when the caller already rendered it for every recipient. */
export interface MentionEmailComment {
  html: string;
  text: string;
  attachments: Awaited<ReturnType<typeof rewriteTicketImagesToCid>>['attachments'];
}

/**
 * Resolves the per-recipient inputs of a mention fan-out (user row, seat boundary,
 * email preference and locale) with one read each for the whole recipient set,
 * so an @everyone mention does not repeat them per internal user.
 */
export async function prefetchMentionRecipients(
  knex: Knex,
  tenantId: string,
  userIds: readonly string[],
  ticketId?: string,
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
    return { preference: async () => ({ enabled: false }), forUser: () => null };
  }
  const mailableIds = mailable.map(user => user.user_id);
  const [recipients, locales, preference] = await Promise.all([
    resolveTicketNotificationRecipients(knex, tenantId, { ticketId }, mailableIds.map(userId => ({ userId }))),
    resolveInternalUserEmailLocales(knex, tenantId, mailableIds),
    createEmailNotificationPreferenceResolver(knex, tenantId, USER_MENTION_SUBTYPE, mailableIds),
  ]);
  const byId = new Map(mailable.map((user, index): [string, MentionEmailRecipient] => [user.user_id, {
    email: user.email,
    recipient: recipients[index],
    locale: locales.get(user.user_id)!,
  }]));
  return { preference, forUser: userId => byId.get(userId) ?? null };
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
 * Sends the existing @-mention email template independently of the in-app channel.
 * Email preference and recipient checks stay aligned with
 * the notification settings UI and other event-email subscribers.
 */
export async function deliverUserMentionEmail(
  knex: Knex,
  tenantId: string,
  userId: string,
  input: MentionEmailContext,
  batch: MentionRecipientBatch,
  renderedComment?: MentionEmailComment,
): Promise<boolean> {
  const target = batch.forUser(userId);
  if (!target) return false;

  // Same recipient boundary as the in-app mention: a seat technician is mailed only about an
  // in-scope ticket whose comment audience admits them, and never for task or document mentions.
  const admission = await selectAudienceContent(
    target.recipient, input.ticketAudience ? [{ audience: input.ticketAudience.audience }] : undefined);
  if (!admission.admitted || recipientRendering(target.recipient, 'msp') !== 'msp') return false;

  const preference = await batch.preference(userId);
  if (!preference.enabled || !preference.subtypeId) return false;

  const isTask = input.entityType === 'task comment' || input.entityType === 'project_task';
  const isTicket = input.entityType === 'ticket';
  const comment = renderedComment
    ?? await renderMentionComment(knex, tenantId, input.commentContent, isTicket ? input.ticketAudience?.ticketId : undefined);

  const recipients = await sendEventEmail({
    mailClass: input.mailClass,
    boardId: input.boardId,
    ticketEmailEventId: input.ticketEmailEventId,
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
        isTask,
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
    notificationSubtypeId: preference.subtypeId,
  });
  return recipients.length > 0;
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
