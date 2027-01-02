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
import type { InboundFileRefusal } from '@alga-psa/shared/services/email/inboundFileRefusal';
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

/** The importer has already checked each file's bytes against the allowlist for its origin.
 * Body images have a wider list than the upload policy, so this goes to the provider directly and
 * is marked so that the local provider does not apply the upload policy a second time. */
const storage: ConversationFileStorage = {
  async upload(path, content, mimeType) {
    const { StorageProviderFactory } = await import('@alga-psa/storage/StorageProviderFactory');
    const provider = await StorageProviderFactory.createProvider();
    const result = await provider.upload(Buffer.from(content), path, { mime_type: mimeType, origin: 'system-artifact' });
    if (result.path !== path || result.size !== content.length) throw new Error('File storage did not confirm the complete object');
  },
  async download() { throw new Error('Inbound files are never read back'); },
  async delete(path) {
    const { StorageProviderFactory } = await import('@alga-psa/storage/StorageProviderFactory');
    await (await StorageProviderFactory.createProvider()).delete(path);
  },
};

/**
 * A file the sender attached that is not on the message yet. It is recorded with
 * the message, dropped once the file is stored, moved to the refused list if it is
 * deliberately refused, and otherwise shown to readers as missing from `showAt`.
 */
interface InboundMissingFile { id: string; name: string; showAt: string }
/** A file deliberately refused. That is final, so readers are told at once. */
interface InboundRefusedFile { id: string; name: string; reason: InboundFileRefusal }
interface InboundFileLists { missing: InboundMissingFile[]; refused: InboundRefusedFile[] }

/** How long a file may stay unaccounted for before readers are told. Retries that
 * run out say so at once; this covers retries that never get to say anything. */
const MISSING_FILE_NOTICE_AFTER_MS = 15 * 60 * 1000;

/** The `email` metadata of a newly accepted message that arrived with `files`. */
export function inboundMissingFilesMetadata(files: ReadonlyArray<{ id: string; name: string }>, now: Date) {
  const showAt = new Date(now.getTime() + MISSING_FILE_NOTICE_AFTER_MS).toISOString();
  return files.length ? { missingFiles: files.map(({ id, name }): InboundMissingFile => ({ id, name, showAt })) } : {};
}

function fileLists(metadata: unknown): InboundFileLists {
  const parsed = typeof metadata === 'string' ? JSON.parse(metadata) : metadata;
  const email = (parsed as { email?: { missingFiles?: unknown; refusedFiles?: unknown } } | null | undefined)?.email;
  return {
    missing: Array.isArray(email?.missingFiles) ? email.missingFiles : [],
    refused: Array.isArray(email?.refusedFiles) ? email.refusedFiles : [],
  };
}

/** The names to tell a reader about. Pass only metadata of a message they may read. */
export function missingInboundFileNames(metadata: unknown, now = new Date()): string[] {
  return fileLists(metadata).missing.filter((file) => Date.parse(file.showAt) <= now.getTime()).map((file) => file.name);
}

const REFUSALS: Record<InboundFileRefusal, true> = {
  too_large: true, too_many: true, type: true, security: true, invalid: true,
};

/** The refused files to tell a reader about. Pass only metadata of a message they may read. */
export function refusedInboundFiles(metadata: unknown): Array<{ name: string; reason: InboundFileRefusal }> {
  return fileLists(metadata).refused.map(({ name, reason }) => ({
    name, reason: Object.hasOwn(REFUSALS, reason) ? reason : 'invalid',
  }));
}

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

/** Rewrites one message's file lists under the same lock as its files. The message's text
 * and timestamps are untouched, and nothing is announced. Returns the ids still missing. */
async function editInboundFileLists(
  db: Knex, message: InboundMessageRef, edit: (lists: InboundFileLists) => InboundFileLists,
): Promise<string[]> {
  return db.transaction(async (trx) => {
    if (!await holdInboundMessage(trx, message)) return [];
    const scoped = tenantDb(trx, message.tenant);
    const publication = await scoped.table('conversation_message_publications')
      .where({ operation_id: message.operationId }).first('comment_id');
    const key = { comment_id: publication!.comment_id };
    const row = await scoped.table('comments').where(key).forUpdate().first('metadata');
    const before = fileLists(row?.metadata);
    if (!before.missing.length) return [];
    const after = edit(before);
    const metadata = typeof row!.metadata === 'string' ? JSON.parse(row!.metadata) : row!.metadata;
    const { missingFiles: _missing, refusedFiles: _refused, ...email } = metadata.email;
    await scoped.table('comments').where(key).update({
      metadata: JSON.stringify({ ...metadata, email: {
        ...email,
        ...(after.missing.length ? { missingFiles: after.missing } : {}),
        ...(after.refused.length ? { refusedFiles: after.refused } : {}),
      } }),
    });
    return after.missing.map((file) => file.id);
  });
}

/** These files are accounted for and there is nothing to say about them. */
export function settleInboundMessageFiles(db: Knex, message: InboundMessageRef, ids: readonly string[]) {
  return editInboundFileLists(db, message, ({ missing, refused }) => ({
    missing: missing.filter((file) => !ids.includes(file.id)), refused,
  }));
}

/** These files were refused on purpose. Only a file still listed as missing moves,
 * so a redelivery cannot repeat the notice. */
export function refuseInboundMessageFiles(
  db: Knex, message: InboundMessageRef, files: ReadonlyArray<{ id: string; reason: InboundFileRefusal }>,
) {
  const reasons = new Map(files.map((file) => [file.id, file.reason]));
  return editInboundFileLists(db, message, ({ missing, refused }) => ({
    missing: missing.filter((file) => !reasons.has(file.id)),
    refused: [...refused, ...missing.filter((file) => reasons.has(file.id))
      .map(({ id, name }) => ({ id, name, reason: reasons.get(id)! }))],
  }));
}

/** No retry is left for these files, so readers are told now. */
export function abandonInboundMessageFiles(db: Knex, message: InboundMessageRef, ids: readonly string[]) {
  const now = new Date().toISOString();
  return editInboundFileLists(db, message, ({ missing, refused }) => ({
    missing: missing.map((file) => ids.includes(file.id) && file.showAt > now ? { ...file, showAt: now } : file),
    refused,
  }));
}

/** The ids of the message's files that are neither stored nor refused. */
export function pendingInboundMessageFiles(db: Knex, message: InboundMessageRef) {
  return settleInboundMessageFiles(db, message, []);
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
