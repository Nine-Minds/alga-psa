import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';

/** Pending images are private even when ordinary document policy permits access. */
export async function deniedTaskDescriptionDrafts(
  db: Knex | Knex.Transaction,
  tenant: string,
  userId: string,
  documentIds: string[],
  action: string = 'read',
): Promise<Set<string>> {
  const denied = new Set<string>();
  if (!documentIds.length) return denied;
  const sessions = await tenantDb(db, tenant).table('project_task_description_upload_sessions')
    .where(builder => {
      for (const id of documentIds) builder.orWhereRaw('document_ids @> ?::jsonb', [JSON.stringify([id])]);
    }).select('document_ids', 'created_by', 'state');
  for (const session of sessions) {
    if (session.created_by !== userId || (session.state === 'discarded' && action !== 'delete')) {
      for (const id of session.document_ids as string[]) denied.add(id);
    }
  }
  return denied;
}
