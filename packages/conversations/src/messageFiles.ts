import type { Knex } from 'knex';
import { assertConversationPostable } from './conversations';
import { CONVERSATION_FILE_OWNER_TYPE } from './files/owners';
import { prepareConversationFilePublication } from './files/publication';
import type { ConversationFileStorage } from './files/types';
import type { ConversationActor, ConversationOwnerRef, PostConversationMessageInput } from './types';

/**
 * The step before posting a message that names files: copies the bytes under the message's
 * operation id, which `publishConversationMessage` then publishes with the message. Call it outside
 * a transaction. A retry returns the same copies.
 */
export async function prepareConversationMessageFiles(
  db: Knex, actor: ConversationActor, owner: ConversationOwnerRef, conversationId: string,
  input: PostConversationMessageInput, storage: ConversationFileStorage,
): Promise<void> {
  // Refuse before any byte moves, with the same answer a message without files gets.
  const { conversation } = await assertConversationPostable(db, actor, owner, conversationId);
  await prepareConversationFilePublication(db, actor, {
    ownerType: CONVERSATION_FILE_OWNER_TYPE, ownerId: conversation.conversationId, conversationId: conversation.conversationId,
  }, input.operationId, input.fileIds ?? [], storage);
}
