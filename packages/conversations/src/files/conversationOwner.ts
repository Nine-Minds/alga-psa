/**
 * Who may reach the files of a named conversation: whoever `getConversation` lets read it, and
 * whoever `assertConversationPostable` lets post to it. Registering is a side effect of the server
 * entry.
 */
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { assertConversationPostable, getConversation } from '../conversations';
import { isConversationError } from '../errors';
import type { ConversationOwnerRef } from '../types';
import { CONVERSATION_FILE_OWNER_TYPE, registerConversationFileOwner, type ConversationFileOwnerAdapter } from './owners';
import type { ConversationFileActor } from './types';

/** The record the conversation belongs to, within the actor's tenant. */
async function recordOf(trx: Knex.Transaction, actor: ConversationFileActor, conversationId: string): Promise<ConversationOwnerRef | null> {
  const row = await tenantDb(trx, actor.tenant).table('conversations')
    .where('conversation_id', conversationId).first('owner_type', 'owner_id');
  return row ? { tenant: actor.tenant, ownerType: row.owner_type, ownerId: row.owner_id } : null;
}

export const conversationFileOwnerAdapter: ConversationFileOwnerAdapter = {
  async holdOwner(trx, tenant, conversationId) {
    return Boolean(await tenantDb(trx, tenant).table('conversations')
      .where('conversation_id', conversationId).forShare().first('conversation_id'));
  },
  async canRead(trx, actor, conversationId) {
    const record = await recordOf(trx, actor, conversationId);
    return record !== null && await getConversation(trx, actor, record, conversationId, { readOnly: true }) !== null;
  },
  async canWrite(trx, actor, conversationId) {
    const record = await recordOf(trx, actor, conversationId);
    if (!record) return false;
    try {
      await assertConversationPostable(trx, actor, record, conversationId);
      return true;
    } catch (error) {
      if (isConversationError(error)) return false;
      throw error;
    }
  },
};

export function registerConversationFileOwnerAccess(): void {
  registerConversationFileOwner(CONVERSATION_FILE_OWNER_TYPE, conversationFileOwnerAdapter);
}

registerConversationFileOwnerAccess();
