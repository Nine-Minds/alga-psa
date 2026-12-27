'use server';

import { withAuth } from '@alga-psa/auth';
import { getConnection, tenantDb } from '@alga-psa/db';
import {
  ConversationError, createConversation, isConversationFileError, prepareConversationMessageFiles, type ConversationFileErrorCode, getConversation, getConversationKind, INTERNAL_CONVERSATION_KIND,
  isConversationError, isTicketConversationsOpen, listConversations, publishConversationMessage, resolveConversationAccess,
  type Conversation, type ConversationAudience, type ConversationErrorCode, type ConversationOwnerRef,
  type ConversationMessagePublication, type CreateConversationInput, type PostConversationMessageInput,
  type ReplyToConversationMessageInput,
} from '@alga-psa/conversations/server';
import { createConversationFileStorage } from '@alga-psa/conversations/files/storage';
import '../lib/conversations/registerTicketConversationAccess';
import { hasLiveTicketSeatArrangement } from '../lib/conversations/seatEligibility';

export type CreateTicketConversationInput = Omit<CreateConversationInput, 'kind' | 'audience'> & {
  audience?: ConversationAudience;
};

export type CreateTicketConversationResult =
  | { ok: true; conversation: Conversation }
  | { ok: false; code: ConversationErrorCode };

export type TicketConversationPublicationResult =
  | { ok: true; publication: ConversationMessagePublication }
  | { ok: false; code: ConversationErrorCode | ConversationFileErrorCode };

async function publishTicketConversationMessage(
  tenant: string, userId: string, ticketId: string, conversationId: string,
  input: PostConversationMessageInput, parentCommentId: string | null,
): Promise<TicketConversationPublicationResult> {
  try {
    const db = await getConnection(tenant);
    const actor = { tenant, userId };
    const owner = ticketOwner(tenant, ticketId);
    if (Array.isArray(input?.fileIds) && input.fileIds.length > 0) {
      await prepareConversationMessageFiles(db, actor, owner, conversationId, input, createConversationFileStorage(tenant));
    }
    const publication = await publishConversationMessage(db, actor, owner, conversationId, input, parentCommentId);
    return { ok: true, publication };
  } catch (error) {
    if (isConversationError(error) || isConversationFileError(error)) return { ok: false, code: error.code };
    throw error;
  }
}

export const postTicketConversationMessage = withAuth(async (
  user, { tenant }, ticketId: string, conversationId: string, input: PostConversationMessageInput,
): Promise<TicketConversationPublicationResult> =>
  publishTicketConversationMessage(tenant, user.user_id, ticketId, conversationId, input, null));

export const replyToTicketConversationMessage = withAuth(async (
  user, { tenant }, ticketId: string, conversationId: string, input: ReplyToConversationMessageInput,
): Promise<TicketConversationPublicationResult> =>
  publishTicketConversationMessage(tenant, user.user_id, ticketId, conversationId, input, input?.parentCommentId ?? ''));

export interface TicketConversationMessage {
  comment_id: string;
  thread_id: string;
  parent_comment_id: string | null;
  user_id: string | null;
  note: string | null;
  markdown_content: string | null;
  created_at: string;
}

export interface TicketConversationDetail {
  conversation: Conversation;
  messages: TicketConversationMessage[];
}

function ticketOwner(tenant: string, ticketId: string): ConversationOwnerRef {
  return { tenant, ownerType: 'ticket', ownerId: ticketId };
}

export const getTicketConversationCreationAudiences = withAuth(async (
  user, { tenant }, ticketId: string,
): Promise<ConversationAudience[]> => {
  if (!await isTicketConversationsOpen(tenant, 'start')) return [];
  const db = await getConnection(tenant);
  const owner = ticketOwner(tenant, ticketId);
  const access = await resolveConversationAccess(owner, { tenant, userId: user.user_id }, { db });
  if (access.status !== 'allowed' || !access.canWrite) return [];

  const kind = getConversationKind(INTERNAL_CONVERSATION_KIND.kind);
  const audiences = access.audiences.filter((audience) => kind?.audiences.includes(audience));
  if (audiences.includes('shared_it') && !await hasLiveTicketSeatArrangement(db, owner, access.ownerClientId)) {
    return audiences.filter((audience) => audience !== 'shared_it');
  }
  return audiences;
});

export const createTicketConversation = withAuth(async (
  user, { tenant }, ticketId: string, input: CreateTicketConversationInput,
): Promise<CreateTicketConversationResult> => {
  const owner = ticketOwner(tenant, ticketId);
  const actor = { tenant, userId: user.user_id };
  const audience = input?.audience === undefined ? 'organization_private' : input.audience;
  try {
    const db = await getConnection(tenant);
    const conversation = await createConversation(db, actor, owner, {
      name: input?.name,
      creationOperationId: input?.creationOperationId,
      kind: INTERNAL_CONVERSATION_KIND.kind,
      audience,
    }, async (trx, access) => {
      if (audience === 'shared_it' && !await hasLiveTicketSeatArrangement(trx, owner, access.ownerClientId, true)) {
        throw new ConversationError('CONVERSATION_AUDIENCE_NOT_ALLOWED');
      }
    });
    return { ok: true, conversation };
  } catch (error) {
    if (isConversationError(error)) return { ok: false, code: error.code };
    throw error;
  }
});

export const listTicketConversations = withAuth(async (user, { tenant }, ticketId: string): Promise<Conversation[]> => {
  return listConversations(await getConnection(tenant), { tenant, userId: user.user_id }, ticketOwner(tenant, ticketId));
});

export const getTicketConversation = withAuth(async (
  user, { tenant }, ticketId: string, conversationId: string,
): Promise<TicketConversationDetail | null> => {
  const db = await getConnection(tenant);
  const conversation = await getConversation(db, { tenant, userId: user.user_id }, ticketOwner(tenant, ticketId), conversationId);
  if (!conversation) return null;

  const scoped = tenantDb(db, tenant);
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
      'message.user_id', 'message.note', 'message.markdown_content', 'message.created_at')
    .orderBy('message.created_at')
    .orderBy('message.comment_id');
  return { conversation, messages: messages.map((message) => ({
    ...message,
    created_at: new Date(message.created_at).toISOString(),
  })) };
});
