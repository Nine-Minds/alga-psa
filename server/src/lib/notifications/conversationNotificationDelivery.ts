import type { Knex } from 'knex';
import logger from '@alga-psa/core/logger';
import { tenantDb, withTransaction } from '@alga-psa/db';
import { forcedValue } from '@alga-psa/core/capability';
import {
  isConversationUuid, isTicketConversationsOpen, TICKET_CONVERSATIONS_CAPABILITY,
  resolveConversationAccess, type ConversationAudience, type ConversationNotificationKey,
} from '@alga-psa/conversations/server';
import '@alga-psa/tickets/lib/conversations/registerTicketConversationAccess';
import { extractMentionUserIds } from '@alga-psa/shared/lib/mentionUserIds';
import { flagStaleSendingDeliveries, readDelivery, type DeliveryLedger } from '@alga-psa/shared/lib/deliveryLedger';
import { getAllTicketAssignees } from '@alga-psa/shared/lib/tickets/ticketAssignees';
import { createNotificationFromTemplateInternal } from '@alga-psa/notifications/actions/internal-notification-actions/internalNotificationActions';
import { buildTicketSummaryEmailContext, fetchTicketForEmail } from '../eventBus/subscribers/ticketEmailSubscriber';
import { resolveTenantAppBase } from '@alga-psa/tenancy/server';
import { recordPath, recordUrl } from '@alga-psa/types';
import {
  prefetchMentionRecipients, renderMentionComment, sendConversationNotificationEmail,
} from './mentionEmailDelivery';

const EVENTS = 'conversation_message_events';
const LEDGER: DeliveryLedger = {
  table: 'conversation_notification_deliveries',
  keyColumns: ['comment_id', 'user_id', 'delivery_kind'],
};
const BATCH_SIZE = 50;
const LEASE_MS = 2 * 60_000;
const STALE_EMAIL_CLAIM_MS = 2 * LEASE_MS;

type Message = {
  conversationId: string;
  ticketId: string;
  authorId: string | null;
  audience: ConversationAudience;
  note: string;
};

async function loadPublishedMessage(db: Knex, { tenant, commentId }: ConversationNotificationKey): Promise<Message | undefined> {
  const scoped = tenantDb(db, tenant);
  const events = scoped.table('conversation_message_events as event')
    .where({ 'event.comment_id': commentId, 'event.owner_type': 'ticket' });
  const comments = scoped.tenantJoin(events, 'comments as message', 'event.comment_id', 'message.comment_id', {
    on: (join) => join.andOn('event.owner_id', '=', 'message.ticket_id'),
  });
  const threads = scoped.tenantJoin(comments, 'comment_threads as thread', 'message.thread_id', 'thread.thread_id', {
    on: (join) => join.andOn('message.ticket_id', '=', 'thread.ticket_id')
      .andOn('event.conversation_id', '=', 'thread.conversation_id'),
  });
  return scoped.tenantJoin(threads, 'conversations as conversation', 'event.conversation_id', 'conversation.conversation_id', {
    on: (join) => join.andOn('event.owner_id', '=', 'conversation.owner_id')
      .andOn('event.owner_type', '=', 'conversation.owner_type')
      .andOn('thread.collaboration_audience', '=', 'conversation.audience'),
  }).where({
    'message.publish_state': 'published',
    'message.is_internal': true,
    'message.is_system_generated': false,
    'thread.is_internal': true,
  }).whereNull('message.deleted_at').first({
    conversationId: 'event.conversation_id',
    ticketId: 'event.owner_id',
    authorId: 'event.author_id',
    audience: 'conversation.audience',
    note: 'message.note',
  });
}

function participants(db: Knex, tenant: string, message: Message) {
  return tenantDb(db, tenant).table('conversation_participants').where({
    conversation_id: message.conversationId, owner_type: 'ticket', owner_id: message.ticketId,
  });
}

async function currentRecipients(db: Knex, tenant: string, message: Message, mentions: Set<string>): Promise<Set<string>> {
  const [assignees, followers] = await Promise.all([
    getAllTicketAssignees(db, tenant, message.ticketId),
    participants(db, tenant, message).whereIn('follow_state', ['on', 'off']).select('user_id', 'follow_state'),
  ]);
  const optedOut = new Set(followers.filter(row => row.follow_state === 'off').map(row => row.user_id));
  const recipients = new Set([
    ...mentions,
    ...assignees.filter(userId => !optedOut.has(userId)),
    ...followers.filter(row => row.follow_state === 'on').map(row => row.user_id),
  ]);
  if (message.authorId) recipients.delete(message.authorId);
  return recipients;
}

async function authorizeRecipient(
  db: Knex, key: ConversationNotificationKey, message: Message, userId: string, mentioned: boolean,
): Promise<boolean> {
  const { tenant } = key;
  if (!await isTicketConversationsOpen(tenant, 'serve')) throw new Error('Conversation delivery is unavailable');

  const current = await loadPublishedMessage(db, key);
  if (!current) return false;
  // Rebuild a queued attempt if the stored content changed during preparation.
  if (current.note !== message.note || current.audience !== message.audience) throw new Error('Message changed during delivery');

  if (!mentioned) {
    const participant = await participants(db, tenant, current).where('user_id', userId).first('follow_state');
    if (participant?.follow_state === 'off') return false;
    if (participant?.follow_state !== 'on' && !(await getAllTicketAssignees(db, tenant, current.ticketId)).includes(userId)) return false;
  }

  const access = await resolveConversationAccess(
    { tenant, ownerType: 'ticket', ownerId: current.ticketId }, { tenant, userId }, { db, throwOnProviderError: true },
  );
  return access.status === 'allowed' && access.audiences.includes(current.audience);
}

async function deliverRecipients(db: Knex, key: ConversationNotificationKey): Promise<boolean> {
  const { tenant, commentId } = key;
  const message = await loadPublishedMessage(db, key);
  if (!message) return true;

  const mentions = new Set(extractMentionUserIds(message.note, { includeNestedContent: true })
    .filter(isConversationUuid).map(id => id.toLowerCase()));
  const recipients = await currentRecipients(db, tenant, message, mentions);
  if (!recipients.size) return true;

  const scoped = tenantDb(db, tenant);
  const [ticket, author, comment] = await Promise.all([
    fetchTicketForEmail(db, tenant, message.ticketId),
    message.authorId && scoped.table('users').where('user_id', message.authorId).first('first_name', 'last_name'),
    renderMentionComment(db, tenant, message.note),
  ]);
  if (!ticket) return true;

  const authorName = (author && [author.first_name, author.last_name].filter(Boolean).join(' ')) || 'Someone';
  const suffix = `?conversation=${message.conversationId}#comment-${commentId}`;
  const link = `${recordPath('ticket', message.ticketId)}${suffix}`;
  const ticketAudience = { ticketId: message.ticketId, audience: message.audience };
  const commentPreview = comment.text.slice(0, 100);
  // Followers and assignees get the native comment template, which shows the ticket's details.
  let ticketDetails: ReturnType<typeof buildTicketSummaryEmailContext> | undefined;
  const loadTicketDetails = async () =>
    (await (ticketDetails ??= buildTicketSummaryEmailContext(db, tenant, ticket, message.authorId ?? undefined))).baseTicketContext;
  let complete = true;

  for (const userId of recipients) {
    const mentioned = mentions.has(userId);
    const identity = { comment_id: commentId, user_id: userId };
    const inApp = async () => withTransaction(db, async (trx) => {
      if (!await authorizeRecipient(trx, key, message, userId, mentioned)) return;
      await createNotificationFromTemplateInternal(trx, {
        tenant, user_id: userId, link, ticketAudience, type: 'info',
        category: mentioned ? 'messages' : 'tickets',
        template_name: mentioned ? 'user-mentioned-in-comment' : 'ticket-comment-added',
        data: {
          commentAuthor: authorName, authorName, commentPreview,
          ticketNumber: ticket.ticket_number, ticketId: ticket.ticket_number,
        },
        metadata: { ticketId: message.ticketId, commentId, conversationId: message.conversationId },
      }, { delivery: {
        ledger: LEDGER, key: { ...identity, delivery_kind: 'in_app' }, extra: { updated_at: new Date() },
      } });
    });
    const email = async () => {
      const deliveryKey = { ...identity, delivery_kind: 'email' };
      const read = () => readDelivery<{ state: string }>(db, LEDGER, tenant, deliveryKey);
      const existing = await read();
      if (existing && existing.state !== 'failed') return;
      if (!await authorizeRecipient(db, key, message, userId, mentioned)) return;

      const subtype = mentioned ? 'user-mentioned' : 'Ticket Comment Added';
      const batch = await prefetchMentionRecipients(db, tenant, [userId], message.ticketId, subtype);
      const target = batch.forUser(userId);
      if (!target) return;
      const { baseUrl } = await resolveTenantAppBase(tenant, 'msp', { knex: db });
      const url = `${recordUrl('ticket', message.ticketId, baseUrl)}${suffix}`;
      const authorizeSend = async () => {
        // The email template is ready. Check access and the current address and preferences
        // after claiming and before starting transport. Rate limits return to this sweep too.
        const fresh = (await prefetchMentionRecipients(db, tenant, [userId], message.ticketId, subtype)).forUser(userId);
        if (fresh && fresh.email !== target.email) throw new Error('Recipient address changed during delivery');
        return Boolean(fresh) && await authorizeRecipient(db, key, message, userId, mentioned);
      };
      try {
        await sendConversationNotificationEmail(db, tenant, userId, {
          authorName, entityType: 'ticket', entityId: message.ticketId,
          entityName: `#${ticket.ticket_number} ${ticket.title}`, contextName: ticket.title,
          url, mailClass: 'ticket', boardId: ticket.board_id ?? undefined, ticketAudience,
        }, batch, comment, mentioned ? null : await loadTicketDetails(), { ledger: LEDGER, key: deliveryKey, extra: { updated_at: new Date() } }, authorizeSend);
      } catch (error) {
        const outcome = await read();
        // A claim stuck in sending has an unknown outcome. It stays terminal for automation.
        if (!outcome || outcome.state === 'failed') throw error;
      }
      if ((await read())?.state === 'failed') throw new Error('Email delivery needs retry');
    };

    const results = await Promise.allSettled([inApp(), email()]);
    if (results.some(result => result.status === 'rejected')) complete = false;
  }
  return complete;
}

/** The lease bounds recovery contention. Only the per-channel ledger owns effects. */
export async function dispatchConversationNotification(db: Knex, key: ConversationNotificationKey): Promise<void> {
  if (db.isTransaction) throw new Error('Conversation delivery requires a root connection');
  const { tenant, commentId } = key;
  const pending = () => tenantDb(db, tenant).table(EVENTS).where('comment_id', commentId);
  try {
    if (!await isTicketConversationsOpen(tenant, 'serve')) return;
    const now = new Date();
    const lease = new Date(now.getTime() + LEASE_MS);
    if (!await pending().where('notification_due_at', '<=', now).update({ notification_due_at: lease })) return;
    if (await deliverRecipients(db, key) && await isTicketConversationsOpen(tenant, 'serve')) {
      await pending().where('notification_due_at', lease).update({ notification_due_at: null });
    } else {
      // If the lease expired during an attempt, another sweep may have seen the
      // in-flight email claim. Retain a known failure even if that sweep closed the event.
      await pending().update({ notification_due_at: new Date(Date.now() + 2 * LEASE_MS) });
      logger.warn('[conversations] Notification work remains due for retry', { tenant, commentId });
    }
  } catch {
    logger.error('[conversations] Notification recovery will retry', { tenant, commentId });
  }
}

async function reconcileAbandonedEmailClaims(db: Knex, tenant?: string): Promise<void> {
  if (tenant) {
    await flagStaleSendingDeliveries(db, LEDGER, tenant, ['email'], STALE_EMAIL_CLAIM_MS);
    return;
  }

  // Find stale claims on the ledger itself, including those whose attention events are closed.
  // Discovery reads only tenant keys. The helper updates within each tenant.
  const stale = await tenantDb(db, '__conversation_notification_recovery__')
    .unscoped(LEDGER.table, 'Discover tenants with abandoned conversation email claims')
    .where({ delivery_kind: 'email', state: 'sending', requires_reconciliation: false })
    .where('updated_at', '<', new Date(Date.now() - STALE_EMAIL_CLAIM_MS))
    .distinct('tenant').orderBy('tenant').limit(BATCH_SIZE);
  for (const row of stale) {
    await flagStaleSendingDeliveries(db, LEDGER, row.tenant, ['email'], STALE_EMAIL_CLAIM_MS);
  }
}

/** Runs on the existing recurring publication recovery job, which also runs across all tenants. */
export async function reconcileConversationNotifications(db: Knex, tenant?: string): Promise<void> {
  const force = forcedValue(process.env.FORCE_CAPABILITIES, TICKET_CONVERSATIONS_CAPABILITY);
  if (force === 'off' || force === 'malformed') return;
  const events = tenant
    ? tenantDb(db, tenant).table(EVENTS)
    : tenantDb(db, '__conversation_notification_recovery__').unscoped(EVENTS, 'Scheduled conversation notification recovery across tenants');
  const due = await events.where('notification_due_at', '<=', new Date())
    .orderBy(['notification_due_at', 'tenant', 'comment_id']).limit(BATCH_SIZE)
    .select('tenant', 'comment_id');
  for (const row of due) {
    await dispatchConversationNotification(db, { tenant: row.tenant, commentId: row.comment_id });
  }
  await reconcileAbandonedEmailClaims(db, tenant);
}
