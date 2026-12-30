import type { Knex } from 'knex';
import logger from '@alga-psa/core/logger';
import { tenantDb } from '@alga-psa/db';
import { isConversationUuid } from './access';
import { ConversationError } from './errors';
import { isShareTicket, readShareMessage } from './shareMessageAccess';
import type { ConversationActor, ConversationOwnerRef } from './types';

export interface ConversationShareOrigin {
  sourceCommentId: string;
  sourceConversationId: string | null;
  sourceRevision: string;
  sourceContentHash: string;
}

export type ConversationShareProvenance = ConversationShareOrigin & {
  kind: 'conversation-share-v1';
  fileOperationId: string | null;
};

export function shareProvenance(value: unknown): ConversationShareProvenance | null {
  const origin = value as Partial<ConversationShareProvenance> | null | undefined;
  if (origin?.kind !== 'conversation-share-v1') return null;
  if (!isConversationUuid(origin.sourceCommentId) ||
      (origin.sourceConversationId !== null && !isConversationUuid(origin.sourceConversationId)) ||
      typeof origin.sourceRevision !== 'string' || !Number.isFinite(Date.parse(origin.sourceRevision)) ||
      typeof origin.sourceContentHash !== 'string' || !/^[0-9a-f]{64}$/.test(origin.sourceContentHash) ||
      (origin.fileOperationId !== null && !isConversationUuid(origin.fileOperationId))) {
    throw new ConversationError('INVALID_CONVERSATION_DRAFT');
  }
  return origin as ConversationShareProvenance;
}

export async function recordConversationShare(trx: Knex.Transaction, owner: ConversationOwnerRef, destinationCommentId: string,
  destinationConversationId: string | null, origin: ConversationShareProvenance, hasFiles: boolean): Promise<void> {
  if (destinationCommentId === origin.sourceCommentId) throw new ConversationError('CONVERSATION_DRAFT_COMMENT_NOT_FOUND');
  const [inserted] = await tenantDb(trx, owner.tenant).table('conversation_lineage').insert({
    tenant: owner.tenant, ticket_id: owner.ownerId, destination_comment_id: destinationCommentId,
    destination_conversation_id: destinationConversationId, source_comment_id: origin.sourceCommentId,
    source_conversation_id: origin.sourceConversationId, source_revision: origin.sourceRevision,
    source_content_hash: origin.sourceContentHash, file_operation_id: hasFiles ? origin.fileOperationId : null,
    created_at: new Date(),
  }).onConflict(['tenant', 'destination_comment_id']).ignore().returning('destination_comment_id');
  if (!inserted) throw new ConversationError('CONVERSATION_OPERATION_CONFLICT');
}

/** Absence, unreadable destinations and unreadable origins all have the same response. */
export async function getConversationShareOrigin(db: Knex, actor: ConversationActor, owner: ConversationOwnerRef,
  destinationCommentId: string): Promise<ConversationShareOrigin | null> {
  if (!isShareTicket(actor, owner) || !isConversationUuid(destinationCommentId)) return null;
  try {
    return await db.transaction(async trx => {
      const destination = await readShareMessage(trx, actor, owner, destinationCommentId);
      if (!destination) return null;
      const row = await tenantDb(trx, owner.tenant).table('conversation_lineage').where({
        ticket_id: owner.ownerId, destination_comment_id: destinationCommentId,
        destination_conversation_id: destination.conversation_id,
      }).first();
      if (!row) return null;
      const source = await readShareMessage(trx, actor, owner, row.source_comment_id);
      if (!source || source.conversation_id !== row.source_conversation_id) return null;
      return {
        sourceCommentId: row.source_comment_id,
        sourceConversationId: row.source_conversation_id,
        sourceRevision: new Date(row.source_revision).toISOString(),
        sourceContentHash: row.source_content_hash,
      };
    });
  } catch {
    // Never attach a failing source query or its identifiers to the viewer's response.
    logger.warn('conversation_share_origin_unavailable');
    return null;
  }
}
