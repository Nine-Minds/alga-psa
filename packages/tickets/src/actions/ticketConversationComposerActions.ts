'use server';

import { withAuth } from '@alga-psa/auth';
import { getConnection, withTransaction } from '@alga-psa/db';
import {
  assertConversationPostable, canReadConversation, describePreparedConversationDraftFiles, isConversationError, requireReadableConversation,
  type ConversationErrorCode,
} from '@alga-psa/conversations/server';
import { conversationFileUploadLimit, type ConversationFileErrorCode } from '@alga-psa/conversations';
import {
  CONVERSATION_FILE_OWNER_TYPE, ConversationFileError, isConversationFileError, resolveReadableFile, uploadConversationFile,
} from '@alga-psa/conversations/files';
import { createConversationFileStorage } from '@alga-psa/conversations/files/storage';
import { findMentionUsers, type MentionUser } from '@alga-psa/user-composition/lib/mentionUsers';
import { ticketConversationOwner } from '../lib/conversations/ticketConversations';
import type { TicketConversationFile } from '../lib/conversations/conversationView';

export type TicketConversationUploadResult =
  | { ok: true; file: TicketConversationFile }
  | { ok: false; code: ConversationErrorCode | ConversationFileErrorCode };

/** Stages one of the author's files on a conversation, for a draft to select. Retrying `fileId` is safe. */
export const uploadTicketConversationFile = withAuth(async (
  user, { tenant }, ticketId: string, conversationId: string, formData: FormData,
): Promise<TicketConversationUploadResult> => {
  try {
    const file = formData.get('file') as File | null;
    const fileId = String(formData.get('fileId') ?? '');
    if (!file || typeof file.arrayBuffer !== 'function' || file.size > conversationFileUploadLimit()) {
      throw new ConversationFileError('INVALID_FILE');
    }
    const db = await getConnection(tenant);
    const actor = { tenant, userId: user.user_id };
    // The conversation must be this ticket's and open to the author before any byte is read.
    const { conversation } = await assertConversationPostable(
      db, actor, ticketConversationOwner(tenant, ticketId), conversationId);
    const stored = await uploadConversationFile(db, actor, {
      ownerType: CONVERSATION_FILE_OWNER_TYPE, ownerId: conversation.conversationId,
      conversationId: conversation.conversationId,
    }, {
      fileId, fileName: file.name, mimeType: file.type || 'application/octet-stream',
      content: new Uint8Array(await file.arrayBuffer()),
    }, createConversationFileStorage(tenant));
    return { ok: true, file: { fileId: stored.fileId, fileName: stored.fileName, size: stored.size } };
  } catch (error) {
    if (isConversationError(error) || isConversationFileError(error)) return { ok: false, code: error.code };
    throw error;
  }
});

/**
 * Names and sizes of the files a restored draft selects. A file that can no longer be attached is
 * left out, which is how the composer knows it is gone.
 */
export const describeTicketConversationFiles = withAuth(async (
  user, { tenant }, ticketId: string, conversationId: string, fileIds: string[],
): Promise<TicketConversationFile[]> => {
  const db = await getConnection(tenant);
  const actor = { tenant, userId: user.user_id };
  const { conversation } = await requireReadableConversation(
    db, actor, ticketConversationOwner(tenant, ticketId), conversationId);
  if (!Array.isArray(fileIds)) return [];
  const files: TicketConversationFile[] = [];
  const missing: string[] = [];
  for (const fileId of fileIds.slice(0, 100)) {
    try {
      const row = await withTransaction(db, (trx) => resolveReadableFile(trx, actor, fileId));
      if (row.owner_type !== CONVERSATION_FILE_OWNER_TYPE || row.owner_id !== conversation.conversationId) continue;
      files.push({ fileId: row.file_id, fileName: row.file_name, size: Number(row.file_size) });
    } catch (error) {
      if (!isConversationFileError(error)) throw error;
      missing.push(fileId);
    }
  }
  if (missing.length > 0) {
    try {
      files.push(...await describePreparedConversationDraftFiles(db, actor,
        ticketConversationOwner(tenant, ticketId), conversation.conversationId, missing));
    } catch (error) {
      if (!isConversationError(error)) throw error;
    }
  }
  return files;
});

/** The people who can be mentioned here: those the publisher's mention check admits. */
export const searchTicketConversationMentions = withAuth(async (
  user, { tenant }, ticketId: string, conversationId: string, query: string,
): Promise<MentionUser[]> => {
  const db = await getConnection(tenant);
  const actor = { tenant, userId: user.user_id };
  let conversation;
  try {
    ({ conversation } = await requireReadableConversation(
      db, actor, ticketConversationOwner(tenant, ticketId), conversationId));
  } catch (error) {
    if (isConversationError(error)) return [];
    throw error;
  }
  return findMentionUsers(db, tenant, user, typeof query === 'string' ? query : '',
    (userId) => canReadConversation(db, conversation, userId));
});
