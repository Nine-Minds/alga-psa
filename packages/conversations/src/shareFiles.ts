import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { isTicketConversationsOpen } from './gate';
import { resolveConversationAccess } from './access';
import { readShareMessage } from './shareMessageAccess';
import { resolveReadableFile } from './files/access';
import { ConversationError } from './errors';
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

type ShareSource = { comment_id: string; conversation_id: string | null };

async function shareSourceFileOperations(trx: Knex.Transaction, owner: ConversationOwnerRef, source: ShareSource) {
  const scoped = tenantDb(trx, owner.tenant);
  const share = await scoped.table('conversation_lineage').where({
    ticket_id: owner.ownerId, destination_comment_id: source.comment_id,
  }).first('file_operation_id');
  const operations: string[] = share?.file_operation_id ? [share.file_operation_id] : [];
  if (source.conversation_id !== null) {
    const publication = await scoped.table('conversation_message_publications').where({
      owner_type: 'ticket', owner_id: owner.ownerId, conversation_id: source.conversation_id, comment_id: source.comment_id,
    }).first('operation_id');
    if (publication?.operation_id && !operations.includes(publication.operation_id)) operations.push(publication.operation_id);
  }
  return operations;
}

export async function listProtectedShareFiles(trx: Knex.Transaction, actor: ConversationActor,
  owner: ConversationOwnerRef, conversationId: string | null, operationId: string) {
  const expected = shareFileOwner(owner, conversationId);
  const rows = await tenantDb(trx, owner.tenant).table('conversation_files')
    .where({ publication_operation_id: operationId, owner_type: expected.ownerType, owner_id: expected.ownerId })
    .select('file_id');
  const files: Array<{ fileId: string; fileName: string; size: number }> = [];
  for (const row of rows) {
    try {
      const file = await resolveReadableFile(trx, actor, row.file_id);
      if (file.conversation_id === expected.conversationId) {
        files.push({ fileId: file.file_id, fileName: file.file_name, size: Number(file.file_size) });
      }
    } catch (error) {
      if (!(error instanceof ConversationFileError) || error.code !== 'FILE_NOT_FOUND') throw error;
    }
  }
  return files;
}

/** The native ticket documents this actor may open, under the rule sharing applies. */
export async function readReadableTicketDocuments(trx: Knex.Transaction, actor: ConversationActor,
  owner: ConversationOwnerRef, documentIds: readonly string[]) {
  const { readNativeShareDocuments } = await import('./nativeShareFiles');
  return readNativeShareDocuments(trx, actor, owner, documentIds);
}

/** Describes only files that the current actor can read from this exact published message. */
export async function listConversationShareFiles(db: Knex, actor: ConversationActor, owner: ConversationOwnerRef, commentId: string) {
  return db.transaction(async trx => {
    const source = await readShareMessage(trx, actor, owner, commentId);
    if (!source) throw new ConversationError('CONVERSATION_NOT_FOUND');
    const operations = await shareSourceFileOperations(trx, owner, source);
    const files: Array<{ fileId: string; fileName: string; size: number }> = [];
    for (const operationId of operations) {
      files.push(...await listProtectedShareFiles(trx, actor, owner, source.conversation_id, operationId));
    }
    if (source.conversation_id === null) {
      const { listNativeShareFiles } = await import('./nativeShareFiles');
      files.push(...await listNativeShareFiles(trx, actor, owner, commentId));
    }
    return files.filter((file) => Number.isSafeInteger(file.size) && file.size >= 0 && file.size <= CONVERSATION_FILE_MAX_BYTES);
  });
}

/** File ids are protected file ids or, for a native attachment, its external file id. */
export async function snapshotShareFile(db: Knex, actor: ConversationActor, owner: ConversationOwnerRef,
  source: ShareSource, fileId: string, storage: ConversationFileStorage) {
  const located = await db.transaction(async trx => {
    const scoped = tenantDb(trx, owner.tenant);
    const message = await readShareMessage(trx, actor, owner, source.comment_id);
    if (!message || message.conversation_id !== source.conversation_id) return notFound();
    const operations = await shareSourceFileOperations(trx, owner, source);

    if (operations.length) {
      const match = await scoped.table('conversation_files').where('file_id', fileId)
        .whereIn('publication_operation_id', operations).first('file_id');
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

    const { locateNativeShareFile } = await import('./nativeShareFiles');
    return locateNativeShareFile(trx, actor, owner, source.comment_id, fileId);
  });

  if (!Number.isSafeInteger(located.size) || located.size < 0 || located.size > CONVERSATION_FILE_MAX_BYTES) return notFound();
  const content = located.protected
    ? await storage.download(located.path)
    : await (await import('./nativeShareFiles')).downloadNativeShareFile(located.path);
  if (content.length !== located.size) throw new ConversationFileError('FILE_CONTENT_MISMATCH');
  if (located.hash) assertConversationFileBytes(content, { size: located.size, contentHash: located.hash });
  return snapshotConversationFile({ ...located, content });
}

export async function publishShareFiles(trx: Knex.Transaction, actor: ConversationActor, owner: ConversationOwnerRef,
  conversationId: string | null, operationId: string, fileIds: readonly string[]) {
  const receipt = await publishSharedFilePublication(trx, actor, operationId, conversationId === null ? undefined : fileIds);
  const expected = shareFileOwner(owner, conversationId);
  if (receipt.ownerType !== expected.ownerType || receipt.ownerId !== expected.ownerId ||
      receipt.conversationId !== expected.conversationId ||
      receipt.manifest.length !== fileIds.length || receipt.manifest.some((file, index) => file.fileId !== fileIds[index])) {
    throw new ConversationFileError('FILE_OPERATION_CONFLICT');
  }
}
