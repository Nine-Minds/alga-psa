import { tenantDb } from '@alga-psa/db';
import type { Knex } from 'knex';

const BATCH_SIZE = 200;
const CONCURRENCY = 10;

/** Objects could not be removed. Nothing that records the remaining ones was removed. */
export class ConversationFileRemovalError extends Error {
  constructor(remaining: number, cause: unknown) {
    super(`${remaining} conversation file object(s) could not be removed: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = 'ConversationFileRemovalError';
  }
}

/**
 * Without the server's storage configuration @alga-psa/storage falls back to a local provider in this
 * worker's own container, where removing a missing file succeeds: every object would be recorded as
 * removed and left behind.
 */
function assertFileStorageConfigured(objectCount: number): void {
  if (process.env.STORAGE_DEFAULT_PROVIDER || process.env.STORAGE_LOCAL_BASE_PATH) return;
  throw new ConversationFileRemovalError(objectCount,
    'No STORAGE_DEFAULT_PROVIDER: this worker would look for tenant files in the local provider. Give this worker '
    + 'the same STORAGE_* values as the server (STORAGE_DEFAULT_PROVIDER, and EDITION=enterprise plus STORAGE_S3_* for s3)');
}

/**
 * Removes the stored objects of a tenant's conversation files, ahead of the rows that record them.
 * The rows are the durable record: each is marked only once its object is gone, so a retry
 * continues where the last attempt stopped, and a failure leaves every remaining object recorded.
 * `file_upload_session_files` holds the objects a ticket deletion has not removed yet.
 * Held conversation replies (`email_conversation_held_sources`) are removed the same way.
 *
 * Every path is this tenant's own: `conversations/<tenant>/<fileId>`, the path the conversation
 * file engine derives, or `email-conversation-held/<tenant>/…` for a held reply. Removing an
 * object that is already gone succeeds.
 */
export async function removeConversationFileObjects(
  knex: Knex,
  tenant: string,
  stores: { files: boolean; pending: boolean; heldReplies?: boolean },
): Promise<number> {
  const db = tenantDb(knex, tenant);
  const prefix = `conversations/${tenant}/`;
  const heldPrefix = `email-conversation-held/${tenant}/`;
  const objects: Array<{ path: string; fileId?: string; pendingFileId?: string; heldId?: string }> = [];
  if (stores.files) {
    const rows: Array<{ file_id: string }> = await db.table('conversation_files').whereNull('purged_at').select('file_id');
    objects.push(...rows.map(({ file_id }) => ({ path: `${prefix}${file_id}`, fileId: file_id })));
  }
  if (stores.pending) {
    const rows: Array<{ file_id: string; storage_path: string }> = await db.table('file_upload_session_files')
      .where((query) => query.where('storage_path', 'like', `${prefix}%`).orWhere('storage_path', 'like', `${heldPrefix}%`))
      .select('file_id', 'storage_path');
    objects.push(...rows.map(({ file_id, storage_path }) => ({ path: storage_path, pendingFileId: file_id })));
  }
  if (stores.heldReplies) {
    const rows: Array<{ quarantine_id: string; object_key: string }> = await db.table('email_conversation_held_sources')
      .whereNull('purged_at').where('object_key', 'like', `${heldPrefix}%`).select('quarantine_id', 'object_key');
    objects.push(...rows.map(({ quarantine_id, object_key }) => ({ path: object_key, heldId: quarantine_id })));
  }
  if (objects.length === 0) return 0;
  assertFileStorageConfigured(objects.length);

  // Loaded on use: a tenant without conversation files needs no storage configuration.
  const { StorageProviderFactory } = await import('@alga-psa/storage/StorageProviderFactory');
  const provider = await StorageProviderFactory.createProvider();
  let removed = 0;
  let failure: unknown;
  for (let start = 0; start < objects.length; start += BATCH_SIZE) {
    const batch = objects.slice(start, start + BATCH_SIZE);
    const gone: typeof batch = [];
    for (let offset = 0; offset < batch.length; offset += CONCURRENCY) {
      await Promise.all(batch.slice(offset, offset + CONCURRENCY).map(async (object) => {
        try {
          await provider.delete(object.path);
          gone.push(object);
        } catch (error) {
          failure = error;
        }
      }));
    }
    const fileIds = gone.flatMap(({ fileId }) => (fileId ? [fileId] : []));
    if (fileIds.length) {
      // Citus forbids volatile functions in UPDATE, so the wall clock is bound.
      const now = new Date();
      await db.table('conversation_files').whereIn('file_id', fileIds).whereNull('discarded_at').update({ discarded_at: now });
      await db.table('conversation_files').whereIn('file_id', fileIds).update({ purged_at: now });
    }
    const pendingIds = gone.flatMap(({ pendingFileId }) => (pendingFileId ? [pendingFileId] : []));
    if (pendingIds.length) await db.table('file_upload_session_files').whereIn('file_id', pendingIds).delete();
    const heldIds = gone.flatMap(({ heldId }) => (heldId ? [heldId] : []));
    if (heldIds.length) {
      await db.table('email_conversation_held_sources').whereIn('quarantine_id', heldIds).update({ purged_at: new Date() });
    }
    removed += gone.length;
    // Stop at the first batch that fails: a store that is down would fail every one after it.
    if (gone.length < batch.length) throw new ConversationFileRemovalError(objects.length - removed, failure);
  }
  return removed;
}
