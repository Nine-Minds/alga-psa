import type { Knex } from 'knex';
import logger from '@alga-psa/core/logger';
import { tenantDb } from '@alga-psa/db';
import { isConversationUuid } from './access';
import { ConversationError } from './errors';
import { CONVERSATION_SHARE_READ_BATCH_SIZE } from './limits';
import { listProtectedShareFiles } from './shareFiles';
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

interface ShareLineageRow {
  ticket_id: string;
  destination_comment_id: string;
  destination_conversation_id: string | null;
  source_comment_id: string;
  source_conversation_id: string | null;
  source_revision: Date;
  source_content_hash: string;
  file_operation_id: string | null;
}

async function projectShare(trx: Knex.Transaction, actor: ConversationActor, owner: ConversationOwnerRef,
  row: ShareLineageRow, includeMainFiles: boolean) {
  const destination = await readShareMessage(trx, actor, owner, row.destination_comment_id);
  if (!destination || destination.conversation_id !== row.destination_conversation_id) return null;
  const source = await readShareMessage(trx, actor, owner, row.source_comment_id);
  const origin: ConversationShareOrigin | null = source && source.conversation_id === row.source_conversation_id ? {
    sourceCommentId: row.source_comment_id,
    sourceConversationId: row.source_conversation_id,
    sourceRevision: new Date(row.source_revision).toISOString(),
    sourceContentHash: row.source_content_hash,
  } : null;
  // Copied files belong to the published destination's audience. Origin has its own check.
  const files = includeMainFiles && destination.conversation_id === null && row.file_operation_id
    ? await listProtectedShareFiles(trx, actor, owner, null, row.file_operation_id) : [];
  return origin || files.length ? { origin, files } : null;
}

/** Absence, unreadable destinations and unreadable origins all have the same response. */
export async function getConversationShareOrigin(db: Knex, actor: ConversationActor, owner: ConversationOwnerRef,
  destinationCommentId: string): Promise<ConversationShareOrigin | null> {
  if (!isShareTicket(actor, owner) || !isConversationUuid(destinationCommentId)) return null;
  try {
    return await db.transaction(async trx => {
      const row = await tenantDb(trx, owner.tenant).table<ShareLineageRow>('conversation_lineage').where({
        ticket_id: owner.ownerId, destination_comment_id: destinationCommentId,
      }).first();
      return row ? (await projectShare(trx, actor, owner, row, false))?.origin ?? null : null;
    });
  } catch {
    logger.warn('conversation_share_origin_unavailable');
    return null;
  }
}

export type ConversationShareDetails = NonNullable<Awaited<ReturnType<typeof projectShare>>>;

/** Ordinary comments pay one indexed lookup per batch. Only published shares need an audience check. */
export async function listConversationShareDetails(db: Knex, actor: ConversationActor, owner: ConversationOwnerRef,
  destinationCommentIds: readonly string[]): Promise<Record<string, ConversationShareDetails>> {
  if (!isShareTicket(actor, owner) || !Array.isArray(destinationCommentIds) ||
      destinationCommentIds.length > CONVERSATION_SHARE_READ_BATCH_SIZE) return {};
  const ids = destinationCommentIds.filter(isConversationUuid);
  if (!ids.length) return {};
  return db.transaction(async trx => {
    const rows = await tenantDb(trx, owner.tenant).table<ShareLineageRow>('conversation_lineage')
      .where({ ticket_id: owner.ownerId }).whereIn('destination_comment_id', ids);
    const details: Record<string, ConversationShareDetails> = {};
    for (const row of rows) {
      const value = await projectShare(trx, actor, owner, row, true);
      if (value) details[row.destination_comment_id] = value;
    }
    return details;
  });
}
