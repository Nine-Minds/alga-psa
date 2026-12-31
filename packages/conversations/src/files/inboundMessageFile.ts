/**
 * Attaches a file to a message the inbound writer already published. The sender
 * is not a user, so there is no access check to ask: authority is the message's
 * own publication receipt, whose author is its operation id only for inbound mail.
 * Nothing else reaches this writer, and the public upload, prepare and publish
 * functions are unchanged.
 */
import type { Knex } from 'knex';
import { v5 as uuidv5 } from 'uuid';
import { tenantDb } from '@alga-psa/db';
import { CONVERSATION_FILE_MAX_COUNT } from '../limits';
import { FILES, PUBLICATIONS } from './access';
import './conversationOwner';
import { ConversationFileError } from './errors';
import { CONVERSATION_FILE_OWNER_TYPE } from './owners';
import { sha256Hex, snapshotConversationFile } from './snapshot';
import { transferConversationFile } from './transfer';
import type { ConversationFileRow, ConversationFileStorage, PublicationManifestEntry } from './types';

export interface InboundMessageRef { tenant: string; conversationId: string; operationId: string }
export interface InboundMessageFile { fileName: string; mimeType: string; content: Uint8Array }
/** `gone`: the conversation or message was deleted. Nothing was kept. */
export type InboundMessageFileResult = { status: 'stored'; fileId: string } | { status: 'gone' };

/** The importer has already applied the upload policy, which product-extracted images are
 * exempt from, so this goes to the provider directly. */
const storage: ConversationFileStorage = {
  async upload(path, content, mimeType) {
    const { StorageProviderFactory } = await import('@alga-psa/storage/StorageProviderFactory');
    const provider = await StorageProviderFactory.createProvider();
    const result = await provider.upload(Buffer.from(content), path, { mime_type: mimeType });
    if (result.path !== path || result.size !== content.length) throw new Error('File storage did not confirm the complete object');
  },
  async download() { throw new Error('Inbound files are never read back'); },
  async delete(path) {
    const { StorageProviderFactory } = await import('@alga-psa/storage/StorageProviderFactory');
    await (await StorageProviderFactory.createProvider()).delete(path);
  },
};

/** Holds the conversation and message against deletion until `trx` ends. */
async function holdInboundMessage(trx: Knex.Transaction, message: InboundMessageRef): Promise<boolean> {
  const scoped = tenantDb(trx, message.tenant);
  if (!await scoped.table('conversations').where('conversation_id', message.conversationId)
    .forShare().first('conversation_id')) return false;
  // This row lock also serializes every file of one message.
  const receipt = await scoped.table('conversation_message_publications').where({
    operation_id: message.operationId, conversation_id: message.conversationId, author_id: message.operationId,
  }).forUpdate().first('comment_id');
  if (!receipt) return false;
  return Boolean(await scoped.table('comments').where({ comment_id: receipt.comment_id, author_type: 'unknown' })
    .whereNull('deleted_at').forShare().first('comment_id'));
}

/**
 * Throws `INVALID_FILE` or `FILE_LIMIT_EXCEEDED` for a file the engine cannot hold. Any other
 * failure can be retried: the file's id comes from its name and bytes, so a redelivery, another
 * inbound path or a concurrent job arrives at the same row and object.
 */
export async function attachInboundMessageFile(
  db: Knex, message: InboundMessageRef, file: InboundMessageFile,
): Promise<InboundMessageFileResult> {
  const { tenant, conversationId, operationId } = message;
  const snapshot = snapshotConversationFile(file);
  const fileId = uuidv5(JSON.stringify(['inbound', tenant, snapshot.contentHash, snapshot.fileName]), operationId);

  const reserved = await db.transaction(async (trx) => {
    if (!await holdInboundMessage(trx, message)) return null;
    const scoped = tenantDb(trx, tenant);
    const publications = () => scoped.table(PUBLICATIONS).where('operation_id', operationId);
    const publication = await publications().forUpdate().first('manifest');
    const manifest: PublicationManifestEntry[] = !publication ? []
      : typeof publication.manifest === 'string' ? JSON.parse(publication.manifest) : publication.manifest;
    if (!manifest.some((entry) => entry.fileId === fileId)) {
      if (manifest.length >= CONVERSATION_FILE_MAX_COUNT) throw new ConversationFileError('FILE_LIMIT_EXCEEDED');
      manifest.push({
        fileId, sourceFileId: fileId, fileName: snapshot.fileName,
        contentHash: snapshot.contentHash, size: snapshot.size,
      });
      const now = new Date();
      // The message is already published. A file shows on it once its row is `ready`.
      if (publication) {
        await publications().update({ manifest: JSON.stringify(manifest), last_activity_at: now });
      } else {
        await scoped.table(PUBLICATIONS).insert({
          tenant, operation_id: operationId, owner_type: CONVERSATION_FILE_OWNER_TYPE, owner_id: conversationId,
          conversation_id: conversationId, actor_user_id: operationId,
          request_hash: sha256Hex(JSON.stringify(['inbound', tenant, conversationId, operationId])),
          status: 'published', prepared_at: now, published_at: now, last_activity_at: now,
          manifest: JSON.stringify(manifest),
        });
      }
    }
    // Keep the first declared type: another inbound path may name it differently.
    const existing = await scoped.table<ConversationFileRow>(FILES).where('file_id', fileId).first('status', 'mime_type');
    return { ready: existing?.status === 'ready', mimeType: existing?.mime_type ?? snapshot.mimeType };
  });
  if (!reserved) return { status: 'gone' };
  if (reserved.ready) return { status: 'stored', fileId };

  try {
    await transferConversationFile(db, { tenant, userId: operationId },
      { ownerType: CONVERSATION_FILE_OWNER_TYPE, ownerId: conversationId, conversationId },
      { fileId, fileName: snapshot.fileName, mimeType: reserved.mimeType, content: snapshot.content },
      storage, { publicationOperationId: operationId, sourceFileId: fileId });
  } catch (error) {
    // A deletion that overtook the upload has already taken the row and its object.
    if (!await db.transaction((trx) => holdInboundMessage(trx, message))) return { status: 'gone' };
    throw error;
  }
  return { status: 'stored', fileId };
}
