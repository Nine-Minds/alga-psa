import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { hasPermission } from '@alga-psa/authorization/rbac';
import { authorizeAndRedactDocuments } from '@alga-psa/shared/lib/documentAuthorization';
import { applyDocumentProductReadScope } from '@alga-psa/shared/lib/documentProductReadScope';
import { listAudienceCommentAttachments } from '@alga-psa/shared/lib/ticketCommentAttachments';
import { StorageProviderFactory } from '@alga-psa/storage/StorageProviderFactory';
import { ConversationFileError } from './files/errors';
import type { ConversationActor, ConversationOwnerRef } from './types';

const notFound = (): never => { throw new ConversationFileError('FILE_NOT_FOUND'); };

type Attachment = Awaited<ReturnType<typeof listAudienceCommentAttachments>>[number];

async function authorizeNativeShareFile(trx: Knex.Transaction, actor: ConversationActor,
  owner: ConversationOwnerRef, attachment: Attachment) {
  const scoped = tenantDb(trx, owner.tenant);
  const fileId = attachment.file_id;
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
}

export async function locateNativeShareFile(trx: Knex.Transaction, actor: ConversationActor,
  owner: ConversationOwnerRef, sourceCommentId: string, fileId: string) {
  const attachments = await listAudienceCommentAttachments(trx, owner.tenant, owner.ownerId, sourceCommentId, { internalReader: true });
  const attachment = attachments.find(row => row.file_id === fileId);
  if (!attachment) return notFound();
  return authorizeNativeShareFile(trx, actor, owner, attachment);
}

/** The caller has authorized the source comment. Apply the same document checks used when copying. */
export async function listNativeShareFiles(trx: Knex.Transaction, actor: ConversationActor,
  owner: ConversationOwnerRef, sourceCommentId: string) {
  const attachments = await listAudienceCommentAttachments(trx, owner.tenant, owner.ownerId, sourceCommentId, { internalReader: true });
  const files = new Map<string, { fileId: string; fileName: string; size: number }>();
  for (const attachment of attachments) {
    const fileId: unknown = attachment.file_id;
    if (typeof fileId !== 'string' || files.has(fileId)) continue;
    try {
      const file = await authorizeNativeShareFile(trx, actor, owner, attachment);
      files.set(fileId, { fileId, fileName: file.fileName, size: file.size });
    } catch (error) {
      if (!(error instanceof ConversationFileError) || error.code !== 'FILE_NOT_FOUND') throw error;
    }
  }
  return [...files.values()];
}

export async function downloadNativeShareFile(path: string) {
  return (await StorageProviderFactory.createProvider()).download(path);
}
