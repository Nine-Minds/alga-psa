import type { Knex } from 'knex';
import { hasPermission } from '@alga-psa/authorization/rbac';
import { tenantDb } from '@alga-psa/db';
import { StorageProviderFactory } from '@alga-psa/storage/StorageProviderFactory';
import { authorizeAndRedactDocuments } from '@alga-psa/shared/lib/documentAuthorization';
import { applyDocumentProductReadScope } from '@alga-psa/shared/lib/documentProductReadScope';
import { listAudienceCommentAttachments } from '@alga-psa/shared/lib/ticketCommentAttachments';
import { isTicketConversationsOpen } from './gate';
import { resolveConversationAccess } from './access';
import { readShareMessage } from './shareMessageAccess';
import { resolveReadableFile } from './files/access';
import { ConversationFileError } from './files/errors';
import { CONVERSATION_FILE_OWNER_TYPE, MAIN_STREAM_SHARE_FILE_OWNER_TYPE, registerConversationFileOwner } from './files/owners';
import { publishSharedFilePublication } from './files/publication';
import { assertConversationFileBytes, snapshotConversationFile } from './files/snapshot';
import { CONVERSATION_FILE_MAX_BYTES } from './limits';
import type { ConversationFileStorage } from './files/types';
import type { ConversationActor, ConversationOwnerRef } from './types';

const notFound = (): never => { throw new ConversationFileError('FILE_NOT_FOUND'); };

export function shareFileOwner(owner: ConversationOwnerRef, conversationId: string | null) {
  return conversationId === null
    ? { ownerType: MAIN_STREAM_SHARE_FILE_OWNER_TYPE, ownerId: owner.ownerId, conversationId }
    : { ownerType: CONVERSATION_FILE_OWNER_TYPE, ownerId: conversationId, conversationId };
}

registerConversationFileOwner(MAIN_STREAM_SHARE_FILE_OWNER_TYPE, {
  async holdOwner(trx, tenant, ticketId) {
    return Boolean(await tenantDb(trx, tenant).table('tickets').where('ticket_id', ticketId).forShare().first('ticket_id'));
  },
  // This owner has no standalone uploads. The per-file check below establishes read authority.
  async canRead() { return true; },
  async canReadFile(trx, actor, row) {
    if (!row.publication_operation_id) return false;
    const origin = await tenantDb(trx, actor.tenant).table('conversation_lineage').where({
      ticket_id: row.owner_id, destination_conversation_id: null, file_operation_id: row.publication_operation_id,
    }).first('destination_comment_id');
    if (!origin) return false;
    const message = await readShareMessage(trx, actor,
      { tenant: actor.tenant, ownerType: 'ticket', ownerId: row.owner_id }, origin.destination_comment_id);
    return message?.conversation_id === null;
  },
  async canWrite(trx, actor, ticketId) {
    if (!await isTicketConversationsOpen(actor.tenant, 'serve') &&
        !await isTicketConversationsOpen(actor.tenant, 'start')) return false;
    const access = await resolveConversationAccess({ tenant: actor.tenant, ownerType: 'ticket', ownerId: ticketId }, actor, { db: trx });
    return access.status === 'allowed' && access.canWrite;
  },
});

/** File ids are protected file ids or, for a native attachment, its external file id. */
export async function snapshotShareFile(db: Knex, actor: ConversationActor, owner: ConversationOwnerRef,
  source: { comment_id: string; conversation_id: string | null }, fileId: string, storage: ConversationFileStorage) {
  const located = await db.transaction(async trx => {
    const scoped = tenantDb(trx, owner.tenant);
    const message = await readShareMessage(trx, actor, owner, source.comment_id);
    if (!message || message.conversation_id !== source.conversation_id) return notFound();
    const share = await scoped.table('conversation_lineage').where({
      ticket_id: owner.ownerId, destination_comment_id: source.comment_id,
    }).first('file_operation_id');
    let operationId: string | undefined = share?.file_operation_id;
    if (!operationId && source.conversation_id !== null) {
      const publication = await scoped.table('conversation_message_publications').where({
        owner_type: 'ticket', owner_id: owner.ownerId, conversation_id: source.conversation_id, comment_id: source.comment_id,
      }).first('operation_id');
      operationId = publication?.operation_id;
    }

    if (operationId) {
      const match = await scoped.table('conversation_files').where({ file_id: fileId, publication_operation_id: operationId }).first('file_id');
      if (match) {
        const file = await resolveReadableFile(trx, actor, fileId);
        const expected = shareFileOwner(owner, source.conversation_id);
        if (file.owner_type !== expected.ownerType || file.owner_id !== expected.ownerId ||
            file.conversation_id !== expected.conversationId) return notFound();
        return { protected: true as const, fileName: file.file_name, mimeType: file.mime_type, path: file.storage_path,
          size: Number(file.file_size), hash: file.content_hash };
      }
    }
    if (source.conversation_id !== null) return notFound();

    const attachments = await listAudienceCommentAttachments(trx, owner.tenant, owner.ownerId, source.comment_id, { internalReader: true });
    const attachment = attachments.find(row => row.file_id === fileId);
    if (!attachment) return notFound();
    const user = await scoped.table('users').where({ user_id: actor.userId, user_type: 'internal', is_inactive: false }).first();
    if (!user) return notFound();
    const principal = { ...user, apiKeyId: actor.apiKeyId ?? null };
    const document = await scoped.table('documents').where({ document_id: attachment.document_id })
      .modify(query => applyDocumentProductReadScope(query, trx, principal)).first();
    if (!document) return notFound();
    const generalRead = await hasPermission(principal, 'document', 'read', trx);
    if (!generalRead && (!await hasPermission(principal, 'ticket_attachment', 'read', trx) ||
        !await scoped.table('document_associations').where({
          document_id: document.document_id, entity_type: 'ticket', entity_id: owner.ownerId,
        }).first('document_id'))) return notFound();
    const [readable] = await authorizeAndRedactDocuments(trx, owner.tenant, principal, [document]);
    if (readable?.file_id !== fileId) return notFound();

    const file = await scoped.table('external_files').where({ file_id: fileId, is_deleted: false })
      .first('original_name', 'mime_type', 'storage_path', 'file_size', 'content_sha256', 'metadata');
    if (!file || file.metadata?.alga_artifact) return notFound();
    return { protected: false as const, fileName: file.original_name, mimeType: file.mime_type, path: file.storage_path,
      size: Number(file.file_size), hash: file.content_sha256 };
  });

  if (!Number.isSafeInteger(located.size) || located.size < 0 || located.size > CONVERSATION_FILE_MAX_BYTES) return notFound();
  const content = located.protected ? await storage.download(located.path)
    : await (await StorageProviderFactory.createProvider()).download(located.path);
  if (content.length !== located.size) throw new ConversationFileError('FILE_CONTENT_MISMATCH');
  if (located.hash) assertConversationFileBytes(content, { size: located.size, contentHash: located.hash });
  return snapshotConversationFile({ ...located, content });
}

export async function publishShareFiles(trx: Knex.Transaction, actor: ConversationActor, owner: ConversationOwnerRef,
  conversationId: string | null, operationId: string, fileIds: readonly string[]) {
  const receipt = await publishSharedFilePublication(trx, actor, operationId);
  const expected = shareFileOwner(owner, conversationId);
  if (receipt.ownerType !== expected.ownerType || receipt.ownerId !== expected.ownerId ||
      receipt.conversationId !== expected.conversationId ||
      receipt.manifest.length !== fileIds.length || receipt.manifest.some((file, index) => file.fileId !== fileIds[index])) {
    throw new ConversationFileError('FILE_OPERATION_CONFLICT');
  }
}
