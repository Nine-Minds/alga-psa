import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { authorizeProjectsByIds } from '@alga-psa/authorization/projectReadAuthorization';
import { projectIdentityHidden, projectTaskIdentityHidden } from '@alga-psa/authorization/recordProjection';
import { coManagedProjectTagsHidden, projectTaskTagsHidden, type IUserWithRoles } from '@alga-psa/types';
import { hasPermissionAsync } from './authHelpers';

export async function readableProjectIdsForTags(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  projectIds: string[],
): Promise<Set<string>> {
  if (projectIds.length === 0 || !(await hasPermissionAsync(user, 'project', 'read', trx))) return new Set();
  const decisions = await authorizeProjectsByIds(trx, tenant, user, projectIds);
  return new Set(decisions.filter(({ project, allowed, redactedFields }) =>
    allowed && project.project_id
      // The same identity suppression the shared project loader applies: a project whose identity the
      // redactions hide is dropped, never returned through its tag mappings.
      && !projectIdentityHidden(redactedFields)
      && !coManagedProjectTagsHidden(redactedFields),
  ).map(({ project }) => project.project_id!));
}

/**
 * Resolve task tags through the same project decision as project tags: a task whose project is denied,
 * whose identity is hidden, or whose tags are redacted contributes no mapping.
 */
export async function readableProjectTaskIdsForTags(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  taskIds: string[],
): Promise<Set<string>> {
  const ids = Array.from(new Set(taskIds.filter((id) => typeof id === 'string' && id.length > 0)));
  if (ids.length === 0 || !(await hasPermissionAsync(user, 'project', 'read', trx))) return new Set();
  const scopedDb = tenantDb(trx, tenant);
  const query = scopedDb.table('project_tasks as pt');
  scopedDb.tenantJoin(query, 'project_phases as pp', 'pt.phase_id', 'pp.phase_id');
  const rows = await query
    .whereIn('pt.task_id', ids)
    .select<Array<{ task_id: string; project_id: string }>>('pt.task_id', 'pp.project_id');
  const projectIdByTask = new Map(rows.filter((row) => row.project_id)
    .map((row) => [row.task_id, row.project_id] as const));
  const decisions = await authorizeProjectsByIds(trx, tenant, user, [...new Set(projectIdByTask.values())]);
  const readableProjectIds = new Set(decisions.filter(({ allowed, redactedFields }) =>
    allowed && !projectTaskIdentityHidden(redactedFields) && !projectTaskTagsHidden(redactedFields),
  ).map(({ project }) => project.project_id));
  return new Set([...projectIdByTask]
    .filter(([, projectId]) => readableProjectIds.has(projectId))
    .map(([taskId]) => taskId));
}
