import type { Knex } from 'knex';
import { v5 as uuidv5 } from 'uuid';
import { tenantDb } from '@alga-psa/db';
import { CONVERSATION_FILE_MAX_COUNT } from '../limits';
import { ConversationFileError } from './errors';
import { assertActor, assertOwnerAccess, FILES, PUBLICATIONS, resolveReadableFile } from './access';
import { CONVERSATION_FILE_OWNER_TYPE, getConversationFileOwner } from './owners';
import { assertConversationFilePath } from './storagePath';
import { assertConversationFileBytes, isConversationFileUuid, sha256Hex, type ConversationFileSnapshot } from './snapshot';
import { transferConversationFile } from './transfer';
import type {
  ConversationFileActor, ConversationFileOwner, ConversationFilePublicationReceipt, ConversationFileRow, ConversationFileStorage, PublicationManifestEntry,
} from './types';

const iso = (value: Date | string | null): string | null => (value ? new Date(value).toISOString() : null);
const receiptOf = (row: any): ConversationFilePublicationReceipt => ({
  operationId: row.operation_id, ownerType: row.owner_type, ownerId: row.owner_id, conversationId: row.conversation_id, status: row.status,
  requestHash: row.request_hash, manifest: typeof row.manifest === 'string' ? JSON.parse(row.manifest) : row.manifest,
  preparedAt: iso(row.prepared_at)!, publishedAt: iso(row.published_at), abandonedAt: iso(row.abandoned_at),
});
const conflict = (): never => { throw new ConversationFileError('FILE_OPERATION_CONFLICT'); };
const notFound = (): never => { throw new ConversationFileError('FILE_NOT_FOUND'); };

/**
 * Which files may be attached to `destination`, beyond being readable by the actor. A named
 * conversation takes only its own, so no file crosses into another audience through the direct-post path.
 */
export function assertPublishableSource(destination: Pick<ConversationFileOwner, 'ownerType' | 'ownerId'>,
  source: Pick<ConversationFileRow, 'owner_type' | 'owner_id'> | undefined): void {
  if (destination.ownerType !== CONVERSATION_FILE_OWNER_TYPE) return;
  if (source?.owner_type !== destination.ownerType || source.owner_id !== destination.ownerId.toLowerCase()) notFound();
}

/** A copy's id is a function of the operation and its source, so a retry rewrites the same row. */
export const publicationCopyId = (tenant: string, sourceFileId: string, operationId: string): string => uuidv5(`file:${tenant}:${sourceFileId}`, operationId);

/** Prepare operation-scoped copies of `sourceFileIds` on `destination`. Copies stay unreadable
 * until `publishConversationFilePublication` runs in the caller's message transaction.
 *  - same operation id, same request  => the original receipt (idempotent retry; no second copy)
 *  - same operation id, other request => FILE_OPERATION_CONFLICT
 * Each source needs `canRead` on its own owner; the destination needs `canWrite`. */
export async function prepareConversationFilePublication(db: Knex, actorInput: ConversationFileActor, destination: ConversationFileOwner, operationId: string,
  sourceFileIds: readonly string[], storage: ConversationFileStorage): Promise<ConversationFilePublicationReceipt> {
  return preparePublication(db, actorInput, destination, operationId, sourceFileIds, storage);
}

/** Only the sharing engine calls this, after authorizing and snapshotting every source. */
export function prepareSharedFilePublication(db: Knex, actor: ConversationFileActor, destination: ConversationFileOwner, operationId: string,
  snapshots: ReadonlyMap<string, ConversationFileSnapshot>, storage: ConversationFileStorage): Promise<ConversationFilePublicationReceipt> {
  return preparePublication(db, actor, destination, operationId, [...snapshots.keys()], storage, snapshots);
}

async function preparePublication(db: Knex, actorInput: ConversationFileActor, destination: ConversationFileOwner, operationId: string,
  sourceFileIds: readonly string[], storage: ConversationFileStorage,
  snapshots?: ReadonlyMap<string, ConversationFileSnapshot>): Promise<ConversationFilePublicationReceipt> {
  if ((db as Knex.Transaction).isTransaction) throw new ConversationFileError('INVALID_FILE');
  const actor = assertActor(actorInput);
  if (!isConversationFileUuid(operationId) || !isConversationFileUuid(destination?.ownerId) || !Array.isArray(sourceFileIds) || !sourceFileIds.every(isConversationFileUuid)) throw new ConversationFileError('INVALID_FILE');
  if (sourceFileIds.length > CONVERSATION_FILE_MAX_COUNT) throw new ConversationFileError('FILE_LIMIT_EXCEEDED');
  const sources = sourceFileIds.map(id => id.toLowerCase());
  if (sources.length === 0 || new Set(sources).size !== sources.length) throw new ConversationFileError('INVALID_FILE');
  const initialOp = operationId.toLowerCase(), ownerId = destination.ownerId.toLowerCase(), conversationId = destination.conversationId?.toLowerCase() ?? null;
  const requestHash = sha256Hex(JSON.stringify({ actor, destination: { ownerType: destination.ownerType, ownerId, conversationId }, operationId: initialOp, sources,
    ...(snapshots && { sharedSnapshots: [...snapshots.values()].map(({ fileName, mimeType, size, contentHash }) => ({ fileName, mimeType, size, contentHash })) }),
  }));

  const receipt = await db.transaction(async trx => {
    await assertOwnerAccess(trx, actor, destination, 'write');
    if (snapshots && await getConversationFileOwner(destination.ownerType)?.holdOwner?.(trx, actor.tenant, ownerId) === false) {
      return notFound();
    }
    const owner = tenantDb(trx, actor.tenant);
    let op = initialOp;
    for (;;) {
      const existing = await owner.table(PUBLICATIONS).where('operation_id', op).forUpdate().first();
      const row = existing ?? await reserve(op);
      if (row.request_hash !== requestHash || row.actor_user_id !== actor.userId) return conflict();
      if (row.status !== 'abandoned') return receiptOf(row);
      if (!snapshots) return conflict();
      // Keep the abandoned receipt and its storage paths fenced off. Concurrent retries
      // derive the same successor and arbitrate through the existing tenant/operation key.
      op = uuidv5('share-retry', op);
    }

    async function reserve(op: string) {
      const manifest: PublicationManifestEntry[] = [];
      for (const sourceId of sources) {
        const snapshot = snapshots?.get(sourceId);
        if (snapshot) {
          manifest.push({ fileId: publicationCopyId(actor.tenant, sourceId, op), sourceFileId: sourceId,
            fileName: snapshot.fileName, contentHash: snapshot.contentHash, size: snapshot.size, sharedSnapshot: true });
          continue;
        }
        const source = await resolveReadableFile(trx, actor, sourceId);
        assertPublishableSource({ ownerType: destination.ownerType, ownerId }, source);
        manifest.push({ fileId: publicationCopyId(actor.tenant, sourceId, op), sourceFileId: sourceId, fileName: source.file_name, contentHash: source.content_hash, size: Number(source.file_size) });
      }
      const now = new Date();
      await owner.table(PUBLICATIONS).insert({
        tenant: actor.tenant, operation_id: op, owner_type: destination.ownerType, owner_id: ownerId, conversation_id: conversationId, actor_user_id: actor.userId,
        request_hash: requestHash, status: 'prepared', prepared_at: now, last_activity_at: now, manifest: JSON.stringify(manifest),
      }).onConflict(['tenant', 'operation_id']).ignore();
      return owner.table(PUBLICATIONS).where('operation_id', op).forUpdate().first();
    }
  });
  if (receipt.status === 'published') return receipt;

  // Byte transfer happens outside the receipt lock; each copy is itself idempotent.
  for (const entry of receipt.manifest) {
    const snapshot = snapshots?.get(entry.sourceFileId);
    let upload: { fileName: string; mimeType: string; content: Uint8Array };
    if (snapshot) {
      upload = snapshot;
    } else {
      const source = await db.transaction(trx => resolveReadableFile(trx, actor, entry.sourceFileId));
      const content = await storage.download(source.storage_path);
      assertConversationFileBytes(content, entry);
      upload = { fileName: source.file_name, mimeType: source.mime_type, content };
    }
    await transferConversationFile(db, actor, { ownerType: receipt.ownerType, ownerId: receipt.ownerId, conversationId: receipt.conversationId },
      { fileId: entry.fileId, ...upload }, storage,
      { publicationOperationId: receipt.operationId, sourceFileId: entry.sourceFileId });
  }
  await db.transaction(trx => tenantDb(trx, actor.tenant).table(PUBLICATIONS).where('operation_id', receipt.operationId).where('status', 'prepared').update({ last_activity_at: new Date() }));
  return receipt;
}

/** Runs INSIDE the caller's message transaction. Locks the receipt, asserts every manifest copy
 * is ready, live and matches its recorded hash and size, then flips prepared → published. */
export function publishConversationFilePublication(trx: Knex.Transaction, actor: ConversationFileActor, operationId: string,
  verifyCopy?: (sourceFileId: string, copy: ConversationFileRow) => Promise<void>,
): Promise<ConversationFilePublicationReceipt> {
  return publishFilePublication(trx, actor, operationId, false, verifyCopy);
}

export function publishSharedFilePublication(trx: Knex.Transaction, actor: ConversationFileActor, operationId: string,
  selectedCopyIds?: readonly string[],
): Promise<ConversationFilePublicationReceipt> {
  return publishFilePublication(trx, actor, operationId, true, undefined, selectedCopyIds);
}

/** A copy that is still what its receipt recorded, on the receipt's own owner. */
function assertReceiptCopy(row: { owner_type: string; owner_id: string }, entry: PublicationManifestEntry,
  copy: ConversationFileRow | undefined): ConversationFileRow {
  if (!copy || copy.status !== 'ready' || copy.discarded_at || copy.purged_at || copy.owner_type !== row.owner_type || copy.owner_id !== row.owner_id
    || copy.content_hash !== entry.contentHash || Number(copy.file_size) !== entry.size || copy.file_name !== entry.fileName || copy.source_file_id !== entry.sourceFileId) return conflict();
  return copy;
}

/**
 * The author's selected share copies while they are still private to a draft, for a review of what
 * publishing them would send. Locks the receipt, then its copies, under the authority publishing
 * them needs. Runs INSIDE the caller's transaction and returns the copies in the order asked for.
 */
export async function lockPreparedSharedCopies(trx: Knex.Transaction, actorInput: ConversationFileActor, operationId: string,
  copyIds: readonly string[],
): Promise<ConversationFileRow[]> {
  if (!trx?.isTransaction) throw new ConversationFileError('INVALID_FILE');
  const actor = assertActor(actorInput);
  if (!isConversationFileUuid(operationId)) return notFound();
  const owner = tenantDb(trx, actor.tenant);
  const row = await owner.table(PUBLICATIONS).where('operation_id', operationId.toLowerCase()).forUpdate().first();
  if (!row || row.actor_user_id !== actor.userId) return notFound();
  const receipt = receiptOf(row);
  if (receipt.manifest.some(entry => !entry.sharedSnapshot)) return notFound();
  if (row.status !== 'prepared') return conflict();
  await assertOwnerAccess(trx, actor, { ownerType: row.owner_type, ownerId: row.owner_id }, 'write');
  const copies = await owner.table<ConversationFileRow>(FILES).where('publication_operation_id', receipt.operationId).forUpdate();
  return copyIds.map(id => {
    const entry = receipt.manifest.find(file => file.fileId === id) ?? conflict();
    const copy = assertReceiptCopy(row, entry, copies.find(c => c.file_id === id));
    assertConversationFilePath(copy);
    return copy;
  });
}

async function publishFilePublication(trx: Knex.Transaction, actorInput: ConversationFileActor,
  operationId: string, sharedSnapshot: boolean,
  verifyCopy?: (sourceFileId: string, copy: ConversationFileRow) => Promise<void>,
  selectedCopyIds?: readonly string[],
): Promise<ConversationFilePublicationReceipt> {
  if (!trx?.isTransaction) throw new ConversationFileError('INVALID_FILE');
  const actor = assertActor(actorInput);
  if (!isConversationFileUuid(operationId)) return notFound();
  const owner = tenantDb(trx, actor.tenant);
  const row = await owner.table(PUBLICATIONS).where('operation_id', operationId.toLowerCase()).forUpdate().first();
  if (!row || row.actor_user_id !== actor.userId) return notFound();
  const receipt = receiptOf(row);
  if (receipt.manifest.some(entry => Boolean(entry.sharedSnapshot) !== sharedSnapshot)) return notFound();
  if (row.status === 'published' && !verifyCopy) return receipt;
  if (row.status !== 'prepared') return conflict();
  await assertOwnerAccess(trx, actor, { ownerType: row.owner_type, ownerId: row.owner_id }, 'write');
  const manifest = selectedCopyIds === undefined ? receipt.manifest : selectedCopyIds.map(id => {
    const entry = receipt.manifest.find(file => file.fileId === id);
    return entry ?? conflict();
  });
  if (!manifest.length || new Set(manifest.map(file => file.fileId)).size !== manifest.length) return conflict();
  const copies = await owner.table<ConversationFileRow>(FILES).where('publication_operation_id', receipt.operationId).forUpdate();
  const sources = sharedSnapshot ? [] : await owner.table<ConversationFileRow>(FILES)
    .whereIn('file_id', receipt.manifest.map(entry => entry.sourceFileId));
  for (const entry of manifest) {
    if (!sharedSnapshot) assertPublishableSource(receipt, sources.find(source => source.file_id === entry.sourceFileId));
    const copy = assertReceiptCopy(row, entry, copies.find(c => c.file_id === entry.fileId));
    await verifyCopy?.(entry.sourceFileId, copy);
  }
  const now = new Date();
  // A published receipt makes its live copies readable. Mark omitted copies discarded in the
  // same transaction so only the selected copies can be read.
  if (manifest.length < receipt.manifest.length) {
    await owner.table(FILES).where('publication_operation_id', receipt.operationId)
      .whereNotIn('file_id', manifest.map(file => file.fileId)).whereNull('discarded_at')
      .update({ discarded_at: now, cleanup_next_attempt_at: now });
  }
  await owner.table(PUBLICATIONS).where('operation_id', receipt.operationId).update({
    status: 'published', published_at: now, last_activity_at: now,
    ...(selectedCopyIds !== undefined && { manifest: JSON.stringify(manifest) }),
  });
  return { ...receipt, manifest, status: 'published', publishedAt: now.toISOString() };
}

/** prepared → abandoned: the copies are discarded for cleanup. A published receipt cannot be abandoned. */
export async function abandonConversationFilePublication(db: Knex, actorInput: ConversationFileActor, operationId: string): Promise<ConversationFilePublicationReceipt> {
  const actor = assertActor(actorInput);
  if (!isConversationFileUuid(operationId)) return notFound();
  return db.transaction(async trx => {
    const owner = tenantDb(trx, actor.tenant);
    const row = await owner.table(PUBLICATIONS).where('operation_id', operationId.toLowerCase()).forUpdate().first();
    if (!row || row.actor_user_id !== actor.userId) return notFound();
    if (row.status === 'published') return conflict();
    if (row.status === 'abandoned') return receiptOf(row);
    const now = new Date();
    await owner.table(PUBLICATIONS).where('operation_id', row.operation_id).update({ status: 'abandoned', abandoned_at: now, last_activity_at: now });
    await owner.table(FILES).where('publication_operation_id', row.operation_id).whereNull('discarded_at').update({ discarded_at: now, cleanup_next_attempt_at: now });
    return { ...receiptOf(row), status: 'abandoned' as const, abandonedAt: now.toISOString() };
  });
}
