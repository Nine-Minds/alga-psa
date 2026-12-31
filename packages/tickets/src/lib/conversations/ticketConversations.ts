import type { CommentAuthorType } from '@alga-psa/types';
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import {
  ConversationError, createConversation, getConversation, INTERNAL_CONVERSATION_KIND,
  type Conversation, type ConversationActor, type ConversationAudience, type ConversationOwnerRef,
  type CreateConversationInput,
} from '@alga-psa/conversations/server';
import './registerTicketConversationAccess';
import { hasLiveTicketSeatArrangement } from './seatEligibility';

export type CreateTicketConversationInput = Omit<CreateConversationInput, 'kind' | 'audience'> & {
  audience?: ConversationAudience;
};

export interface TicketConversationMessage {
  comment_id: string;
  thread_id: string;
  parent_comment_id: string | null;
  user_id: string | null;
  author_type?: CommentAuthorType;
  note: string | null;
  markdown_content: string | null;
  created_at: string;
}

export interface TicketConversationDetail {
  conversation: Conversation;
  messages: TicketConversationMessage[];
}

export function ticketConversationOwner(tenant: string, ticketId: string): ConversationOwnerRef {
  return { tenant, ownerType: 'ticket', ownerId: ticketId };
}

export function createInternalTicketConversation(
  db: Knex, actor: ConversationActor, owner: ConversationOwnerRef, input: CreateTicketConversationInput,
): Promise<Conversation> {
  const audience = input?.audience === undefined ? 'organization_private' : input.audience;
  return createConversation(db, actor, owner, {
    name: input?.name,
    creationOperationId: input?.creationOperationId,
    kind: INTERNAL_CONVERSATION_KIND.kind,
    audience,
  }, async (trx, access) => {
    if (audience === 'shared_it' && !await hasLiveTicketSeatArrangement(trx, owner, access.ownerClientId, true)) {
      throw new ConversationError('CONVERSATION_AUDIENCE_NOT_ALLOWED');
    }
  });
}

export async function readTicketConversation(
  db: Knex, actor: ConversationActor, owner: ConversationOwnerRef, conversationId: string,
): Promise<TicketConversationDetail | null> {
  const conversation = await getConversation(db, actor, owner, conversationId);
  if (!conversation) return null;

  const scoped = tenantDb(db, conversation.tenant);
  const threads = scoped.table('comment_threads as thread').where({
    'thread.ticket_id': conversation.ownerId,
    'thread.conversation_id': conversation.conversationId,
    'thread.collaboration_audience': conversation.audience,
    'thread.is_internal': true,
  });
  const comments = scoped.tenantJoin(threads, 'comments as message', 'thread.thread_id', 'message.thread_id', {
    on: (join) => join.andOn('message.ticket_id', '=', 'thread.ticket_id'),
  });
  // Keep a parent reference only within the same ticket and thread.
  const withParent = scoped.tenantJoin(comments, 'comments as parent', 'message.parent_comment_id', 'parent.comment_id', {
    type: 'left',
    on: (join) => join.andOn('parent.ticket_id', '=', 'message.ticket_id').andOn('parent.thread_id', '=', 'message.thread_id'),
  });
  const messages: Array<Omit<TicketConversationMessage, 'created_at'> & { created_at: Date }> = await withParent
    .where('message.publish_state', 'published')
    .where('message.is_internal', true)
    .whereNull('message.deleted_at')
    .select('message.comment_id', 'message.thread_id', 'parent.comment_id as parent_comment_id',
      'message.user_id', 'message.author_type', 'message.note', 'message.markdown_content', 'message.created_at')
    .orderBy('message.created_at')
    .orderBy('message.comment_id');
  return { conversation, messages: messages.map((message) => ({
    ...message,
    created_at: new Date(message.created_at).toISOString(),
  })) };
}
