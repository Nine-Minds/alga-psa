'use server';

import { withAuth, withOptionalAuth } from '@alga-psa/auth';
import { getConnection } from '@alga-psa/db';
import {
  acknowledgeConversationMessages, countOpenEmailConversations, getConversationKind, INTERNAL_CONVERSATION_KIND, isConversationFileError,
  isConversationError, isConversationUuid, isTicketConversationsOpen, listConversationAttention, listConversations, prepareConversationMessageFiles,
  publishConversationMessage, resolveConversationAccess, setConversationFollowing, setConversationStatus,
  type Conversation, type ConversationAttention, type ConversationAudience, type ConversationErrorCode, type ConversationFileErrorCode,
  type ConversationMessagePublication, type ConversationStatus, type PostConversationMessageInput,
  type ReplyToConversationMessageInput,
} from '@alga-psa/conversations/server';
import { createConversationFileStorage } from '@alga-psa/conversations/files/storage';
import { readTicketConversationActivity, type TicketConversationActivityEntry } from '../lib/conversations/ticketConversationActivity';
import { hasLiveTicketSeatArrangement } from '../lib/conversations/seatEligibility';
import {
  createInternalTicketConversation, readTicketConversation, ticketConversationOwner,
  type CreateTicketConversationInput,
} from '../lib/conversations/ticketConversations';
import { viewTicketConversation, type TicketConversationViewDetail } from '../lib/conversations/conversationView';

export type {
  CreateTicketConversationInput, TicketConversationDetail, TicketConversationMessage,
} from '../lib/conversations/ticketConversations';
export type {
  TicketConversationFile, TicketConversationViewDetail, TicketConversationViewMessage,
} from '../lib/conversations/conversationView';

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
    const owner = ticketConversationOwner(tenant, ticketId);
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

export const getTicketConversationCreationAudiences = withAuth(async (
  user, { tenant }, ticketId: string,
): Promise<ConversationAudience[]> => {
  if (!await isTicketConversationsOpen(tenant, 'start')) return [];
  const db = await getConnection(tenant);
  const owner = ticketConversationOwner(tenant, ticketId);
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
  const owner = ticketConversationOwner(tenant, ticketId);
  const actor = { tenant, userId: user.user_id };
  try {
    const db = await getConnection(tenant);
    const conversation = await createInternalTicketConversation(db, actor, owner, input);
    return { ok: true, conversation };
  } catch (error) {
    if (isConversationError(error)) return { ok: false, code: error.code };
    throw error;
  }
});

export const listTicketConversations = withOptionalAuth(async (user, ctx, ticketId: string): Promise<Conversation[]> => {
  if (!user || !ctx) return [];
  const { tenant } = ctx;
  return listConversations(await getConnection(tenant), { tenant, userId: user.user_id }, ticketConversationOwner(tenant, ticketId));
});

export const getTicketConversation = withOptionalAuth(async (
  user, ctx, ticketId: string, conversationId: string, commentId?: string,
): Promise<TicketConversationViewDetail | null> => {
  if (!user || !ctx || (commentId !== undefined && !isConversationUuid(commentId))) return null;
  const { tenant } = ctx;
  const db = await getConnection(tenant);
  const actor = { tenant, userId: user.user_id };
  const detail = await readTicketConversation(db, actor, ticketConversationOwner(tenant, ticketId), conversationId);
  if (commentId !== undefined && !detail?.messages.some((message) => message.comment_id === commentId.toLowerCase())) return null;
  return detail && viewTicketConversation(db, actor, detail);
});

export const getTicketConversationActivity = withOptionalAuth(async (
  user, ctx, ticketId: string, commentId?: string,
): Promise<TicketConversationActivityEntry[] | null> => {
  if (!user || !ctx || (commentId !== undefined && !isConversationUuid(commentId))) return null;
  const { tenant } = ctx;
  const entries = await readTicketConversationActivity(
    await getConnection(tenant), { tenant, userId: user.user_id }, ticketConversationOwner(tenant, ticketId),
  );
  if (commentId !== undefined && !entries?.some((entry) => entry.commentId === commentId.toLowerCase())) return null;
  return entries;
});

export const canReadTicketConversationAnchor = withOptionalAuth(async (
  user, ctx, ticketId: string, commentId: string,
): Promise<boolean> => {
  if (!user || !ctx || typeof commentId !== 'string') return false;
  const { tenant } = ctx;
  const messages = await readTicketConversationActivity(
    await getConnection(tenant), { tenant, userId: user.user_id }, ticketConversationOwner(tenant, ticketId), commentId,
  );
  return Boolean(messages?.length);
});

export type TicketConversationAttentionResult = { ok: true } | { ok: false; code: ConversationErrorCode };

async function attentionResult(write: () => Promise<unknown>): Promise<TicketConversationAttentionResult> {
  try {
    await write();
    return { ok: true };
  } catch (error) {
    if (isConversationError(error)) return { ok: false, code: error.code };
    throw error;
  }
}

export const getTicketConversationAttention = withAuth(async (
  user, { tenant }, ticketId: string,
): Promise<ConversationAttention[]> =>
  listConversationAttention(await getConnection(tenant), { tenant, userId: user.user_id }, ticketConversationOwner(tenant, ticketId)));

export const acknowledgeTicketConversationMessages = withAuth(async (
  user, { tenant }, ticketId: string, conversationId: string, commentIds: string[],
): Promise<TicketConversationAttentionResult> =>
  attentionResult(async () => acknowledgeConversationMessages(await getConnection(tenant),
    { tenant, userId: user.user_id }, ticketConversationOwner(tenant, ticketId), conversationId, commentIds)));

export const setTicketConversationFollowing = withAuth(async (
  user, { tenant }, ticketId: string, conversationId: string, following: boolean,
): Promise<TicketConversationAttentionResult> =>
  attentionResult(async () => setConversationFollowing(await getConnection(tenant),
    { tenant, userId: user.user_id }, ticketConversationOwner(tenant, ticketId), conversationId, following)));

export const setTicketConversationStatus = withAuth(async (
  user, { tenant }, ticketId: string, conversationId: string, status: ConversationStatus,
): Promise<TicketConversationAttentionResult> =>
  attentionResult(async () => setConversationStatus(await getConnection(tenant),
    { tenant, userId: user.user_id }, ticketConversationOwner(tenant, ticketId), conversationId, status)));

export const countOpenTicketEmailConversations = withAuth(async (
  user, { tenant }, ticketId: string,
): Promise<number> =>
  countOpenEmailConversations(await getConnection(tenant), { tenant, userId: user.user_id }, ticketConversationOwner(tenant, ticketId)));
