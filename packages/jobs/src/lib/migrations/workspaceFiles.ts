import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { AMP_LIMITS, AMP_PROTECTED_FILE_ID_PREFIX, type AmpPackageRows } from '@alga-psa/migration-spec';
import {
  CONVERSATION_FILE_STORES,
  conversationFileExportSource,
  type ConversationFileExportSource,
  type ConversationFileStore,
  type ExportableConversationFile,
} from '@alga-psa/shared/lib/conversationFileExport';
import { createAmpTemporaryDirectory, type AmpAttachmentInput } from '@alga-psa/migration-sdk';
import { notCarriedId, UNREADABLE_FILE_DETAIL, unreadableFileDetail } from './transferBlockers';
import { ACCEPTABLE_AREAS } from './uncarriedRecords';
import { StorageProviderFactory } from '@alga-psa/storage/StorageProviderFactory';
import type { StorageProviderInterface } from '@alga-psa/storage/providers/StorageProvider';
import {
  CO_MANAGED_EXPORT_PROFILE,
  WorkspaceExportLimitError,
  appendRow,
  workspaceId,
  type WorkspaceExportProfile,
  type WorkspaceExportSignals,
} from './workspaceExport';

/** Native object locators must belong to the snapshot's tenant before provider I/O. */
export function tenantFileLocator(tenant: string, input: unknown): string {
  if (typeof input !== 'string' || /[\\\x00-\x1f]/.test(input)) throw new Error('Invalid tenant file locator');
  const parts = input.replace(/^\//, '').split('/');
  if (parts.some(part => !part || part === '.' || part === '..') ||
    !(parts[0] === tenant && parts.length >= 2 || parts[0] === 'pdfs' && parts[1] === tenant && parts.length >= 3)) throw new Error('File locator is outside the exporting tenant');
  return input;
}

/**
 * A records-only export takes no bytes, so it says that named conversations hold files. It asks the
 * table rather than the store's reader: nothing is opened.
 */
export async function declareNamedConversationFilesLeftOut(
  trx: Knex.Transaction, tenant: string, rows: AmpPackageRows, signals?: WorkspaceExportSignals,
): Promise<void> {
  if (!await trx.schema.hasTable('conversation_files')) return;
  const own = tenantDb(trx, tenant);
  const published = await own.tenantJoin(own.table('conversation_files as file'), 'conversation_file_publications as receipt',
    'file.publication_operation_id', 'receipt.operation_id')
    .where({ 'file.status': 'ready', 'receipt.status': 'published' }).whereNull('file.discarded_at').whereNull('file.purged_at')
    .first('file.file_id');
  if (!published) return;
  const statement = { packageRecordId: notCarriedId('records', 'ticket_conversation_files'), reason: 'deferred' as const,
    detail: `${ACCEPTABLE_AREAS.ticket_conversation_files.label}: these records are not part of this export.` };
  appendRow(rows, 'exclusions', { package_record_id: statement.packageRecordId, reason: statement.reason, detail: statement.detail });
  signals?.onExclusion?.({ ...statement, code: 'RECORDS_NOT_CARRIED', entity: 'ticket_conversation_files' });
}

/** Stage verified bytes while the metadata snapshot is open. A failure excludes that file; the
 * owned private directory is disposed after packaging, including when the caller fails. */
export async function exportWorkspaceFiles(
  trx: Knex.Transaction,
  tenant: string,
  rows: AmpPackageRows,
  options: {
    provider?: StorageProviderInterface;
    profile?: WorkspaceExportProfile;
    signals?: WorkspaceExportSignals;
  } = {}
) {
  let provider = options.provider;
  const profile = options.profile ?? CO_MANAGED_EXPORT_PROFILE;
  const signals = options.signals;
  const directory = createAmpTemporaryDirectory('package');
  const attachments: AmpAttachmentInput[] = [];
  try {
    const own = tenantDb(trx, tenant);
    let expanded = 0;
    const byDigest = new Map<string, AmpAttachmentInput>();
    const successful = new Set<string>();
    const capture = async (stream: NodeJS.ReadableStream, path: string, declaredSize: number, expectedHash?: string) => {
      const hash = createHash('sha256'); let size = 0;
      const timeout = AbortSignal.timeout(120_000);
      await pipeline(stream, new Transform({ transform(chunk, _encoding, callback) {
        size += chunk.length;
        if (size > declaredSize || size > AMP_LIMITS.attachmentBytes) return callback(new Error('File changed or attachment limit exceeded'));
        hash.update(chunk); callback(null, chunk);
      } }), createWriteStream(path, { flags: 'wx', mode: 0o600 }), { signal: signals?.abortSignal ? AbortSignal.any([signals.abortSignal, timeout]) : timeout });
      const sha256 = hash.digest('hex');
      if (size !== declaredSize || expectedHash && sha256 !== expectedHash) throw new Error('File size or checksum changed during export');
      if (!byDigest.has(sha256)) {
        // A per-file failure becomes an exclusion below. A surface that estimated the
        // package first refuses the whole run on the running total instead, through a
        // typed limit error the caller re-raises; one that cannot offer a records-only
        // run keeps delivering what fits and declaring the rest.
        if (expanded + size > AMP_LIMITS.packageBytes) {
          if (profile.refuseOverPackageLimit) throw new WorkspaceExportLimitError('packageBytes', 'files', AMP_LIMITS.packageBytes);
          throw new Error('AMP package byte limit exceeded');
        }
        expanded += size; const attachment = { sha256, size, filePath: path };
        byDigest.set(sha256, attachment); attachments.push(attachment);
      } else await rm(path, { force: true });
      return { sha256, size };
    };

    let staged = 0;
    for (const record of rows.files ?? []) {
      await signals?.assertNotCancelled?.();
      await signals?.onProgress?.({ entity: 'files', files: staged });
      const id = String(record.source_record_id);
      const source = await own.table('external_files').where({ file_id: id }).first('storage_path', 'file_size', 'is_deleted');
      const path = join(directory, createHash('sha256').update(id).digest('hex'));
      try {
        if (!source || source.is_deleted || !Number.isSafeInteger(Number(source.file_size)) || Number(source.file_size) < 0 || Number(source.file_size) > AMP_LIMITS.attachmentBytes) throw new Error('File unavailable or exceeds cap');
        const locator = tenantFileLocator(tenant, source.storage_path);
        provider ??= await StorageProviderFactory.createProvider();
        const { sha256, size } = await capture(await provider.getReadStream(locator), path, Number(source.file_size));
        successful.add(String(record.package_record_id));
        staged += 1;
        appendRow(rows, 'attachments', {
          package_record_id: `file-content:${id}`, entity_type: 'files', entity_package_record_id: workspaceId('files', id),
          sha256, size, file_name: String(record.name), media_type: record.media_type == null ? null : String(record.media_type),
        });
      } catch (error) {
        await rm(path, { force: true });
        if (error instanceof WorkspaceExportLimitError || signals?.abortSignal?.aborted) throw error;
        appendRow(rows, 'exclusions', { package_record_id: `unreadable-file:${id}`, reason: 'attachment_unreadable', detail: profile.includeBilling ? unreadableFileDetail(String(record.name)) : UNREADABLE_FILE_DETAIL });
      }
    }
    rows.files = (rows.files ?? []).filter(row => successful.has(row.package_record_id));
    // Conversation uploads use their store's own native locator and admission rules. Each store's
    // reader is reused rather than treating its keys as file-store paths.
    const documents: Array<{ document: ExportableConversationFile; source: ConversationFileExportSource }> = [];
    for (const [store, table] of Object.entries(CONVERSATION_FILE_STORES) as Array<[ConversationFileStore, string]>) {
      if (!await trx.schema.hasTable(table) || !await own.table(table).first('tenant')) continue;
      const source = conversationFileExportSource(store);
      if (!source) throw new Error('This workspace stores conversation files, but no reader for them is registered in this process');
      for (const document of await source.list(trx, tenant)) documents.push({ document, source });
    }
    const owners = {
      ticket_comments: new Map((rows.ticket_comments ?? []).map(row => [row.source_record_id, row])),
      work_messages: new Map((rows.work_messages ?? []).map(row => [row.source_record_id, row])),
    };
    const ticketRecords = new Map((rows.tickets ?? []).map(row => [row.source_record_id, row.package_record_id]));
    // One index over every store: exclusion ids must stay unique within the package.
    for (const [index, { document, source }] of documents.entries()) {
      // Only the tenant's own export takes a named conversation's files. The co-managed download
      // says nothing about them: any entry would tell the customer that the conversation exists.
      if (document.namedConversation && profile.name !== 'tenant_owner') continue;
      await signals?.assertNotCancelled?.();
      await signals?.onProgress?.({ entity: 'conversation_files', files: staged });
      if (profile.redactPrivateConversationFiles && document.organizationPrivate) {
        appendRow(rows, 'exclusions', { package_record_id: `private-conversation-file:${index}`, reason: 'msp_private', detail: 'An MSP-private conversation file was excluded.' });
        continue;
      }
      // A named conversation's file never gets a record owner: an ordinary attachment would
      // import as a tenant file anyone holding its id could open.
      const messageEntity = document.projectTask ? 'work_messages' : 'ticket_comments';
      const owner = document.namedConversation ? undefined : owners[messageEntity].get(document.commentId);
      const context = document.namedConversation ? document.protectedContext : undefined;
      if (!owner && !context) {
        appendRow(rows, 'exclusions', { package_record_id: `unlinked-conversation-file:${index}`, reason: 'deferred', detail: 'Conversation file has no included message owner.' });
        continue;
      }
      const path = join(directory, `conversation-${document.attachmentId}`);
      try {
        if (!document.storagePath || !Number.isSafeInteger(document.size) || document.size < 0 || document.size > AMP_LIMITS.attachmentBytes) throw new Error('Attachment unavailable or exceeds limit');
        const content = await capture(await source.open(document), path, document.size, document.contentHash);
        staged += 1;
        if (context) {
          appendRow(rows, 'protected_files', { package_record_id: `${AMP_PROTECTED_FILE_ID_PREFIX}${document.attachmentId}`,
            file_id: document.attachmentId, conversation_id: context.conversationId, audience: context.audience,
            ticket_source_record_id: context.ticketId, ticket_package_record_id: ticketRecords.get(context.ticketId) ?? null,
            message_source_record_id: context.messageId, file_name: document.fileName, media_type: document.mimeType, ...content });
        } else {
          appendRow(rows, 'attachments', { package_record_id: `conversation-file:${document.attachmentId}`, entity_type: messageEntity,
            entity_package_record_id: owner!.package_record_id, file_name: document.fileName, media_type: document.mimeType, ...content });
        }
      } catch (error) {
        await rm(path, { force: true });
        if (error instanceof WorkspaceExportLimitError || signals?.abortSignal?.aborted) throw error;
        appendRow(rows, 'exclusions', { package_record_id: `unreadable-conversation-file:${index}`, reason: 'attachment_unreadable', detail: 'A conversation attachment was unreadable, changed or exceeded package limits.' });
      }
    }
    /** Add a file made into `directory` for this export, or take none of it when the package would pass `ceiling` bytes. */
    const stageLocalFile = async (path: string, ceiling: number): Promise<{ sha256: string; size: number } | null> => {
      const { size } = await stat(path);
      if (size > AMP_LIMITS.attachmentBytes || expanded + size > ceiling) {
        await rm(path, { force: true });
        return null;
      }
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
      const sha256 = hash.digest('hex');
      if (byDigest.has(sha256)) await rm(path, { force: true });
      else {
        expanded += size;
        const attachment = { sha256, size, filePath: path };
        byDigest.set(sha256, attachment);
        attachments.push(attachment);
      }
      return { sha256, size };
    };
    return { attachments, directory, stageLocalFile, dispose: () => rm(directory, { recursive: true, force: true }) };
  } catch (error) { await rm(directory, { recursive: true, force: true }); throw error; }
}
