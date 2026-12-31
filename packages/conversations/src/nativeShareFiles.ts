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

/**
 * The files of these documents the actor may open from this ticket, keyed by document id. The one
 * rule for native ticket documents, decided with one lookup of each kind for the whole batch.
 */
export async function readNativeShareDocuments(trx: Knex.Transaction, actor: ConversationActor,
  owner: ConversationOwnerRef, documentIds: readonly string[]) {
  const files = new Map<string, { protected: false; fileId: string; fileName: string; mimeType: string;
    path: string; size: number; hash: string | null }>();
  if (!documentIds.length) return files;
  const scoped = tenantDb(trx, owner.tenant);
  const user = await scoped.table('users').where({ user_id: actor.userId, user_type: 'internal', is_inactive: false }).first();
  if (!user) return files;
  const principal = { ...user, apiKeyId: actor.apiKeyId ?? null };
  let documents = await scoped.table('documents').whereIn('document_id', [...documentIds])
    .modify(query => applyDocumentProductReadScope(query, trx, principal));
  if (!documents.length) return files;
  if (!await hasPermission(principal, 'document', 'read', trx)) {
    if (!await hasPermission(principal, 'ticket_attachment', 'read', trx)) return files;
    const associated = new Set((await scoped.table('document_associations')
      .where({ entity_type: 'ticket', entity_id: owner.ownerId })
      .whereIn('document_id', documents.map((document: { document_id: string }) => document.document_id))
      .select('document_id')).map(row => row.document_id));
    documents = documents.filter((document: { document_id: string }) => associated.has(document.document_id));
  }
  const readable = await authorizeAndRedactDocuments(trx, owner.tenant, principal, documents);
  const fileIds = readable.flatMap((document: { file_id?: string | null }) => document.file_id ?? []);
  if (!fileIds.length) return files;
  const stored = new Map((await scoped.table('external_files').whereIn('file_id', fileIds).where({ is_deleted: false })
    .select('file_id', 'original_name', 'mime_type', 'storage_path', 'file_size', 'content_sha256', 'metadata'))
    .map(file => [file.file_id, file]));
  for (const document of readable) {
    const file = document.file_id ? stored.get(document.file_id) : undefined;
    if (!file || file.metadata?.alga_artifact) continue;
    files.set(document.document_id, { protected: false, fileId: file.file_id, fileName: file.original_name,
      mimeType: file.mime_type, path: file.storage_path, size: Number(file.file_size), hash: file.content_sha256 });
  }
  return files;
}

export async function locateNativeShareFile(trx: Knex.Transaction, actor: ConversationActor,
  owner: ConversationOwnerRef, sourceCommentId: string, fileId: string) {
  const attachments = await listAudienceCommentAttachments(trx, owner.tenant, owner.ownerId, sourceCommentId, { internalReader: true });
  const attachment = attachments.find(row => row.file_id === fileId);
  if (!attachment) return notFound();
  const file = (await readNativeShareDocuments(trx, actor, owner, [attachment.document_id])).get(attachment.document_id);
  return file?.fileId === fileId ? file : notFound();
}

/** The caller has authorized the source comment. Apply the same document checks used when copying. */
export async function listNativeShareFiles(trx: Knex.Transaction, actor: ConversationActor,
  owner: ConversationOwnerRef, sourceCommentId: string) {
  const attachments = await listAudienceCommentAttachments(trx, owner.tenant, owner.ownerId, sourceCommentId, { internalReader: true });
  const readable = await readNativeShareDocuments(trx, actor, owner, attachments.map(row => row.document_id));
  const files = new Map<string, { fileId: string; fileName: string; size: number }>();
  for (const attachment of attachments) {
    const file = readable.get(attachment.document_id);
    if (file && file.fileId === attachment.file_id) {
      files.set(file.fileId, { fileId: file.fileId, fileName: file.fileName, size: file.size });
    }
  }
  return [...files.values()];
}

export async function downloadNativeShareFile(path: string) {
  return (await StorageProviderFactory.createProvider()).download(path);
}
