/**
 * The ticket-conversations reader of the workspace export hook. Server only. A host that runs an
 * export imports this module (server boot, Temporal worker); `@alga-psa/jobs` never does.
 * It reads stored rows and grants no access: the export keeps its own authority.
 */
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import {
  registerConversationFileExportSource, type ExportableConversationFile,
} from '@alga-psa/shared/lib/conversationFileExport';
import { StorageProviderFactory } from '@alga-psa/storage/StorageProviderFactory';
import { assertConversationFilePath } from './storagePath';

const MAX_FILES = 100_000;

/** Published files only: an unpublished upload is its author's, not yet part of any message. */
export async function listPublishedConversationFilesForExport(db: Knex, tenant: string): Promise<ExportableConversationFile[]> {
  const scoped = tenantDb(db, tenant);
  const files = scoped.table('conversation_files as file')
    .where('file.status', 'ready').whereNull('file.discarded_at').whereNull('file.purged_at');
  const published = scoped.tenantJoin(files, 'conversation_file_publications as receipt',
    'file.publication_operation_id', 'receipt.operation_id');
  const rows: any[] = await scoped.tenantJoin(published, 'conversation_message_publications as message',
    'receipt.operation_id', 'message.operation_id', { type: 'left' })
    .where('receipt.status', 'published')
    .select('file.tenant', 'file.file_id', 'file.file_name', 'file.mime_type', 'file.file_size', 'file.content_hash',
      'file.storage_path', 'message.comment_id')
    .orderBy('file.created_at').orderBy('file.file_id')
    .limit(MAX_FILES + 1);
  if (rows.length > MAX_FILES) throw new Error('Workspace conversation file limit exceeded');
  return rows.map((row) => {
    let storagePath = '';
    try { assertConversationFilePath(row); storagePath = row.storage_path; } catch { /* Listed without a locator, never opened. */ }
    return {
      attachmentId: row.file_id, commentId: row.comment_id ?? '', fileName: row.file_name, mimeType: row.mime_type,
      size: Number(row.file_size), contentHash: row.content_hash, storagePath, projectTask: false,
      // Conservative for a reader that ignores `namedConversation`: never hand these to another organization.
      organizationPrivate: true,
      namedConversation: true,
    };
  });
}

export async function openConversationFileStream(file: Pick<ExportableConversationFile, 'storagePath'>): Promise<NodeJS.ReadableStream> {
  const provider = await StorageProviderFactory.createProvider();
  return provider.getReadStream(file.storagePath);
}

registerConversationFileExportSource('ticket-conversations', {
  list: listPublishedConversationFilesForExport, open: openConversationFileStream,
});
