/* eslint-disable custom-rules/no-feature-to-feature-imports -- Client comments share the ticket publication pipeline. */
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { publishCommentEvent } from '@alga-psa/db/commentEventRegistry';
import { publishStoredWorkflowEvent } from '@alga-psa/event-bus/publishers';
import { convertBlockNoteToMarkdown } from '@alga-psa/formatting/blocknoteUtils';
import { buildTicketCommentAddedPayload } from '@alga-psa/shared/lib/tickets/ticketWorkflowEventPayloads';
import { persistCommentPublication } from '@alga-psa/shared/lib/ticketCommentAttachments';
import { applyCommentResponseState } from '@alga-psa/shared/lib/tickets/responseState';
import { maybeReopenBundleMasterFromChildReply } from '@alga-psa/tickets/actions/ticketBundleUtils';
import { publishTicketUpdate } from '@alga-psa/tickets/lib/liveUpdates';
import Comment from '@alga-psa/tickets/models/comment';
import { COMMENT_RESPONSE_SOURCES, type IUser } from '@alga-psa/types';
import { portalPublicTicketComments } from './clientTicketConversation.server';

async function findOrdinaryReplyParent(trx: Knex.Transaction, tenant: string, ticketId: string, parentCommentId: string) {
  const db = tenantDb(trx, tenant);
  const query = db.table('comments').where({
    'comments.comment_id': parentCommentId,
    'comments.ticket_id': ticketId,
    'comments.is_internal': false,
    'comments.publish_state': 'published',
  }).whereNull('comments.deleted_at');
  db.tenantJoin(query, 'comment_threads as thread', 'comments.thread_id', 'thread.thread_id', { type: 'left' });
  const parent = await query.forUpdate('comments').first('comments.comment_id', 'thread.conversation_id as conversation_id');
  return parent && !parent.conversation_id ? parent : null;
}

export async function writeClientTicketComment(
  trx: Knex.Transaction,
  tenant: string,
  user: Pick<IUser, 'user_id' | 'first_name' | 'last_name' | 'email'>,
  ticketId: string,
  content: string,
  parentCommentId?: string,
  { requireServedParent = false } = {},
): Promise<boolean> {
  const userId = user.user_id;
  if (parentCommentId) {
    const parent = requireServedParent
      ? await portalPublicTicketComments(trx, tenant, ticketId)
        .where('comments.comment_id', parentCommentId).whereNull('comments.deleted_at')
        .forUpdate('comments').first('comments.comment_id')
      : await findOrdinaryReplyParent(trx, tenant, ticketId, parentCommentId);
    if (!parent) return false;
  }
  let markdownContent: string;
  try {
    markdownContent = await convertBlockNoteToMarkdown(content);
  } catch (e) {
    console.error('Error converting client comment to markdown', e);
    markdownContent = '[Error converting content to markdown]';
  }

  const commentId = await Comment.insert(trx, tenant, {
    ticket_id: ticketId,
    parent_comment_id: parentCommentId,
    author_type: 'client',
    note: content,
    is_internal: false,
    is_resolution: false,
    metadata: { responseSource: COMMENT_RESPONSE_SOURCES.CLIENT_PORTAL },
    user_id: userId,
    markdown_content: markdownContent,
  });
  const newComment = await tenantDb(trx, tenant).table('comments').where({ comment_id: commentId }).first();

  // Independent of the response-state tracking setting. Run before
  // applyCommentResponseState so a freshly reopened master receives
  // awaiting_internal in sync_updates mode.
  await maybeReopenBundleMasterFromChildReply(trx, tenant, ticketId, userId);

  const { previousState, newState } = await applyCommentResponseState(trx, {
    tenant, ticketId, authorType: 'client', isInternal: false, userId,
  });
  const responseStateChanged = newState !== previousState;

  // Publish comment added event
  await publishCommentEvent(trx, 'ticket', {
    tenantId: tenant,
    ticketId,
    commentId: newComment.comment_id,
    userId,
    eventType: 'TICKET_COMMENT_ADDED',
  }, async () => {
    await persistCommentPublication(trx, {
      eventType: 'TICKET_COMMENT_ADDED',
      payload: buildTicketCommentAddedPayload({
        tenantId: tenant,
        occurredAt: newComment.created_at ?? new Date().toISOString(),
        ticketId: ticketId,
        commentId: newComment.comment_id,
        userId,
        comment: {
          content: content,
          author: `${user.first_name} ${user.last_name}`,
          isInternal: false
        }
      })
    }, publishStoredWorkflowEvent);
  });

  await publishTicketUpdate({
    tenantId: tenant,
    ticketId,
    updatedFields: responseStateChanged ? ['comments', 'response_state'] : ['comments'],
    updatedBy: {
      userId,
      displayName: `${user.first_name || ''} ${user.last_name || ''}`.trim() || user.email || 'Client User',
    },
    updatedAt: newComment.created_at instanceof Date ? newComment.created_at.toISOString() : new Date().toISOString(),
  });
  return true;
}
