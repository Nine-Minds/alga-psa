import type { Knex } from 'knex';
import { v5 as uuidv5 } from 'uuid';
import { tenantDb } from '@alga-psa/db';
import { AMP_BILLING_TABLES, type AmpEntityType } from '@alga-psa/migration-spec';
import { MIGRATION_PHASE_ORDER } from '../types';
import { audienceColumns } from '@alga-psa/shared/lib/documentCreationAudience';
import { narrowestAudience } from './documentAudience';
import { linkedEntityType } from './documentTargetTypes';
import { SET_ASIDE, importNote } from './seededRowMatching';
import type { ApplierContext } from './context';
import type { AppliedTarget } from './entityAppliers';

/**
 * A document folder belongs to one record, or to the whole workspace, and its path is unique
 * within that owner only: every ticket has its own /Tickets/Attachments. Folders are applied
 * before most of those records exist.
 */
type Row = Record<string, any>;

/** Whether the owner is restored after the folders, so the folder has to wait for it. */
const comesLater = (owner: string): boolean =>
  owner !== 'workspaces' && MIGRATION_PHASE_ORDER.indexOf(owner as AmpEntityType) > MIGRATION_PHASE_ORDER.indexOf('document_folders');

/**
 * Stands in for an owner that is not there yet. The same owner always gets the same one, so
 * the unique index over path and owner already holds while the folders are written.
 */
const standIn = (context: ApplierContext, payload: Row): string =>
  uuidv5(`${payload.target_type}:${payload.target_id}`, context.migrationJobId);

/** The native kind under which a document or a folder of this packaged record is filed. */
export async function nativeOwnerType(trx: Knex.Transaction, context: ApplierContext, target: AmpEntityType, packageRecordId: string): Promise<string | undefined> {
  if (target !== 'services') return linkedEntityType(target);
  const staged = await tenantDb(trx, context.tenant).table('migration_staged_records')
    .where({ migration_job_id: context.migrationJobId, entity_type: target, package_record_id: packageRecordId }).first('payload');
  return linkedEntityType(target, typeof staged?.payload === 'string' ? JSON.parse(staged.payload) : staged?.payload);
}

/** Sets the owner on the row about to be written, or says which row or outcome takes its place. */
export async function settleFolder(trx: Knex.Transaction, context: ApplierContext, id: string, payload: Row, native: Row): Promise<AppliedTarget | null> {
  const folders = () => tenantDb(trx, context.tenant).table('document_folders');
  native.entity_id = null;
  native.entity_type = null;
  if (payload.target_type != null) {
    const target = payload.target_type as AmpEntityType;
    const type = await nativeOwnerType(trx, context, target, String(payload.target_id));
    const restored = type && (context.targetPolicies?.transfer || !(AMP_BILLING_TABLES as readonly string[]).includes(target))
      && await tenantDb(trx, context.tenant).table('migration_staged_records').where({ migration_job_id: context.migrationJobId,
        entity_type: target, package_record_id: String(payload.target_id), validation_state: 'valid' }).first('package_record_id');
    if (!restored) {
      return { targetEntityType: SET_ASIDE, targetEntityId: id, matchedExisting: true, warnings: [importNote('FOLDER_LEFT_OUT', String(native.folder_path))] };
    }
    native.entity_type = type;
    native.entity_id = target === 'workspaces' ? context.tenant
      : comesLater(target) ? standIn(context, payload) : await context.resolveReference(trx, target, String(payload.target_id));
    if (!native.entity_id) throw new Error('Unapplied dependency: document_folders.target_id');
  }
  // The parent may have been left out with its own record.
  if (native.parent_folder_id && !await folders().where({ folder_id: native.parent_folder_id }).first('folder_id')) native.parent_folder_id = null;
  // A package made before folders named their owner has one path many times. Those become one folder.
  const same = await folders().where({ folder_path: native.folder_path, entity_id: native.entity_id, entity_type: native.entity_type })
    .first('folder_id', 'is_client_visible', 'audience');
  if (!same) return null;
  // A combined folder is for those who saw each of them. A package made before audiences carries only the flag:
  // it can narrow `requester` to `organization_private`, and otherwise leaves the stored audience as it is.
  const audience = native.audience === undefined
    ? (same.is_client_visible && native.is_client_visible === true ? 'requester'
      : same.is_client_visible ? 'organization_private' : same.audience)
    : narrowestAudience(same.audience, native.audience);
  const columns = audienceColumns(audience);
  if ((columns.audience !== same.audience || columns.is_client_visible !== same.is_client_visible)
    && !await context.wasThereBefore(trx, 'document_folders', same.folder_id)) {
    await folders().where({ folder_id: same.folder_id }).update({ ...columns });
  }
  return { targetEntityType: 'document_folders', targetEntityId: same.folder_id, matchedExisting: true };
}

/** Gives a folder its owner once every record is restored. Repeating it changes nothing. */
export async function restoreFolderOwner(trx: Knex.Transaction, context: ApplierContext, packageRecordId: string, payload: Row): Promise<void> {
  if (payload.target_type == null || !comesLater(payload.target_type)) return;
  const folders = () => tenantDb(trx, context.tenant).table('document_folders');
  const id = await context.resolveReference(trx, 'document_folders', packageRecordId);
  if (!id) return; // no restored folder to give an owner (a query on folder_id = NULL matched nothing)
  const waiting = await folders().where({ folder_id: id, entity_id: standIn(context, payload) }).first('folder_path', 'entity_type');
  if (!waiting) return;
  const owner = await context.resolveReference(trx, payload.target_type, String(payload.target_id));
  if (!owner) throw new Error('Folder owner has not been applied');
  // Opening a restored record gives it its default folders, which can happen while the import runs.
  const made: string[] = await folders().where({ ...waiting, entity_id: owner }).pluck('folder_id');
  if (made.length) {
    await folders().whereIn('parent_folder_id', made).update({ parent_folder_id: id });
    await folders().whereIn('folder_id', made).delete();
  }
  await folders().where({ folder_id: id }).update({ entity_id: owner });
}

/** Whether a restored folder hangs where the package says. */
export async function assertFolderPlace(trx: Knex.Transaction, context: ApplierContext, id: string, payload: Row): Promise<void> {
  const folder = await tenantDb(trx, context.tenant).table('document_folders').where({ folder_id: id }).first('entity_id', 'entity_type', 'parent_folder_id');
  if (!folder) throw new Error('Restored folder is gone');
  const owner = payload.target_type == null ? null : payload.target_type === 'workspaces' ? context.tenant
    : await context.resolveReference(trx, payload.target_type, String(payload.target_id));
  if (folder.entity_id !== owner || (owner && folder.entity_type !== await nativeOwnerType(trx, context, payload.target_type, String(payload.target_id)))) throw new Error('Folder owner mismatch');
  if (payload.parent_package_record_id == null) return;
  const mappings = () => tenantDb(trx, context.tenant).table('migration_identity_mappings').where({ migration_job_id: context.migrationJobId, entity_type: 'document_folders' });
  const parent = await context.resolveReference(trx, 'document_folders', payload.parent_package_record_id);
  if (!parent) throw new Error('Folder parent mismatch');
  if (folder.parent_folder_id === parent || await mappings().where({ target_entity_id: parent, target_entity_type: SET_ASIDE }).first('target_entity_id')) return;
  // One folder made of several keeps the parent of the first.
  if (Number((await mappings().where({ target_entity_id: id }).count({ records: '*' }).first())?.records) < 2) throw new Error('Folder parent mismatch');
}
