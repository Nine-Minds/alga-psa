/**
 * Removing a migration's own bytes, and finding the ones a crash left behind.
 *
 * An uploaded source file and a pulled part object are the same kind of thing:
 * bytes a migration job owns, which were never documents. They must not leave
 * through `StorageService.deleteFile`, because that publishes
 * `DOCUMENT_DELETED` — a workflow trigger and a search-index removal for a file
 * no document ever referred to. They go through the provider and the file store
 * directly instead, and they go through *this* function wherever they go, so
 * the retention sweep and a cancelled pull cannot drift apart.
 *
 * A part object also carries which job and which part it is, in its file-store
 * metadata. That is what makes an orphan findable: a part whose object was
 * stored a moment before the runner died is in storage but not in the job row,
 * and only the metadata ties it back to the job it belongs to.
 */
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { FileStoreModel } from '@alga-psa/storage/models/storage';
import { StorageProviderFactory } from '@alga-psa/storage/StorageProviderFactory';

/**
 * Delete one migration-owned object: the bytes from the provider, the row from
 * the file store, and no document event.
 *
 * Returns false when there is nothing to delete, so a caller can tell a file
 * that was already swept from one that resisted deletion (which throws).
 */
export async function deleteMigrationSourceObject(
  knex: Knex,
  fileId: string,
  deletedById: string,
): Promise<boolean> {
  const file = await FileStoreModel.findById(knex, fileId);
  if (!file) return false;
  const provider = await StorageProviderFactory.createProvider();
  await provider.delete(file.storage_path);
  await FileStoreModel.softDelete(knex, fileId, deletedById);
  return true;
}

/** What a stored part object records about itself, for the orphan sweep. */
export interface MigrationPullPartTag {
  migrationJobId: string;
  feed: string;
  fileName: string;
  part: number;
}

/**
 * The file-store metadata a part object is stored with. Two keys matter:
 * `migrationJobId` scopes a search to one job — part names repeat across jobs
 * of the same source — and `migrationPullPart` says it is a part at all.
 */
export function migrationPullPartMetadata(tag: MigrationPullPartTag): Record<string, unknown> {
  return {
    migrationJobId: tag.migrationJobId,
    migrationPullPart: { feed: tag.feed, fileName: tag.fileName, part: tag.part },
  };
}

export interface MigrationPullPartObject {
  fileId: string;
  name: string;
}

/** Every part object stored for this job, whether the job row knows it or not. */
export async function listMigrationPullPartObjects(
  knex: Knex,
  tenant: string,
  migrationJobId: string,
): Promise<MigrationPullPartObject[]> {
  const rows = await tenantDb(knex, tenant)
    .table('external_files')
    .where({ is_deleted: false })
    .whereRaw(`metadata ->> 'migrationJobId' = ?`, [migrationJobId])
    .whereRaw(`metadata -> 'migrationPullPart' is not null`)
    .select('file_id', 'original_name');
  return rows.map((row: { file_id: string; original_name: string }) => ({
    fileId: row.file_id,
    name: row.original_name,
  }));
}

/**
 * Remove the part objects of this job that the job row does not name (FR24).
 *
 * A part is stored and only then recorded, so a runner killed in between leaves
 * an object nothing refers to: the next attempt writes that part again under
 * the same name and gets a new object, and the first one would stay for ever.
 * Run before an attempt stores anything, with the row's recorded parts as
 * `keep`, it makes the resumed pull's storage match the row exactly.
 */
export async function removeOrphanedPullPartObjects(
  knex: Knex,
  tenant: string,
  migrationJobId: string,
  keep: readonly string[],
  deletedById: string,
): Promise<MigrationPullPartObject[]> {
  const kept = new Set(keep);
  const stored = await listMigrationPullPartObjects(knex, tenant, migrationJobId);
  const orphans = stored.filter((object) => !kept.has(object.fileId));
  const removed: MigrationPullPartObject[] = [];
  for (const orphan of orphans) {
    // A part that resists deletion is left for the retention sweep; it is bytes
    // to reclaim, never a reason to refuse the pull that is about to resume.
    try {
      if (await deleteMigrationSourceObject(knex, orphan.fileId, deletedById)) removed.push(orphan);
    } catch {
      continue;
    }
  }
  return removed;
}
