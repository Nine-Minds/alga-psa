'use server';

import { withAuth } from '@alga-psa/auth';
import { getConnection } from '@alga-psa/db';
import {
  consumePreparedConversationDraft, discardConversationDraft, getConversationDraft, isConversationError,
  publishConversationDraft, saveConversationDraft, requireTicketConversations,
  prepareConversationShare, listConversationShareDetails, listConversationShareFiles,
  type PrepareConversationShareInput,
  isConversationFileError,
  type ConsumePreparedConversationDraftInput, type ConversationErrorCode, type ConversationFileErrorCode,
  type PublishConversationDraftInput, type SaveConversationDraftInput,
} from '@alga-psa/conversations/server';
import { createConversationFileStorage } from '@alga-psa/conversations/files/storage';
import '../lib/conversations/registerTicketConversationAccess';

type DraftActionResult<T> = { ok: true; result: T } | { ok: false; code: ConversationErrorCode | ConversationFileErrorCode };

async function draftAction<T>(work: () => Promise<T>): Promise<DraftActionResult<T>> {
  try {
    return { ok: true, result: await work() };
  } catch (error) {
    if (isConversationError(error) || isConversationFileError(error)) return { ok: false, code: error.code };
    throw error;
  }
}

const ticketOwner = (tenant: string, ticketId: string) => ({ tenant, ownerType: 'ticket', ownerId: ticketId });

export const getTicketConversationDraft = withAuth(async (
  user, { tenant }, ticketId: string, conversationId: string | null,
) => draftAction(async () => {
  if (conversationId === null) await requireTicketConversations(tenant, 'start');
  return getConversationDraft(
    await getConnection(tenant), { tenant, userId: user.user_id }, ticketOwner(tenant, ticketId), conversationId, { includeContentFormat: conversationId !== null },
  );
}));

export const saveTicketConversationDraft = withAuth(async (
  user, { tenant }, ticketId: string, conversationId: string | null, input: SaveConversationDraftInput,
) => draftAction(async () => saveConversationDraft(
  await getConnection(tenant), { tenant, userId: user.user_id }, ticketOwner(tenant, ticketId), conversationId, input,
)));

export const discardTicketConversationDraft = withAuth(async (
  user, { tenant }, ticketId: string, conversationId: string | null, expectedRevision: number,
) => draftAction(async () => discardConversationDraft(
  await getConnection(tenant), { tenant, userId: user.user_id }, ticketOwner(tenant, ticketId), conversationId, expectedRevision,
)));

export const publishTicketConversationDraft = withAuth(async (
  user, { tenant }, ticketId: string, conversationId: string, input: PublishConversationDraftInput,
) => draftAction(async () => publishConversationDraft(
  await getConnection(tenant), { tenant, userId: user.user_id }, ticketOwner(tenant, ticketId), conversationId, input,
  createConversationFileStorage(tenant),
)));

export const consumePreparedTicketConversationDraft = withAuth(async (
  user, { tenant }, ticketId: string, input: ConsumePreparedConversationDraftInput,
) => draftAction(async () => {
  await requireTicketConversations(tenant, 'start');
  await consumePreparedConversationDraft(
    await getConnection(tenant), { tenant, userId: user.user_id }, ticketOwner(tenant, ticketId), input,
  );
  return null;
}));

export const prepareTicketConversationShare = withAuth(async (
  user, { tenant }, ticketId: string, input: PrepareConversationShareInput,
) => draftAction(async () => {
  await requireTicketConversations(tenant, 'start');
  return prepareConversationShare(
    await getConnection(tenant), { tenant, userId: user.user_id }, ticketOwner(tenant, ticketId), input,
    createConversationFileStorage(tenant),
  );
}));

export const listTicketConversationShareFiles = withAuth(async (
  user, { tenant }, ticketId: string, commentId: string,
) => draftAction(async () => {
  await requireTicketConversations(tenant, 'start');
  return listConversationShareFiles(
    await getConnection(tenant), { tenant, userId: user.user_id }, ticketOwner(tenant, ticketId), commentId,
  );
}));

export const listTicketConversationShareDetails = withAuth(async (
  user, { tenant }, ticketId: string, commentIds: string[],
) => draftAction(async () => {
  await requireTicketConversations(tenant, 'start');
  return listConversationShareDetails(
    await getConnection(tenant), { tenant, userId: user.user_id }, ticketOwner(tenant, ticketId), commentIds,
  );
}));
