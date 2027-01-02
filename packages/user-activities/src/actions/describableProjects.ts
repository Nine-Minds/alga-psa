/**
 * What a caller may be shown of the projects behind the tasks in an activity list. The list holds a user's tasks and
 * may be read by someone else, so the decision is always the caller's.
 */
import type { Knex } from 'knex';
import { hasPermission } from '@alga-psa/auth';
import { createProjectReadDecider } from '@alga-psa/authorization/projectReadAuthorization';
import { isProjectTaskFieldReadable } from '@alga-psa/authorization/projectTaskRelationVisibility';
import { projectReadableRecord } from '@alga-psa/authorization/recordProjection';
import { tenantDb } from '@alga-psa/db';
import type { IUserWithRoles } from '@alga-psa/types';
import { whereProjectTaskOnUsersList } from './activityAssignmentScope';

export interface ListedProjectAccess {
  /** Projects the caller can open. A task of any other project is listed with its basic details only. */
  openable: Set<string>;
  /** Of those, the projects whose task descriptions nothing hides. */
  describable: Set<string>;
}

/** One decision per project among the tasks on a user's list. */
export async function listedProjectAccess(
  trx: Knex | Knex.Transaction,
  tenant: string,
  caller: IUserWithRoles,
  listedUserId: string,
): Promise<ListedProjectAccess> {
  const access: ListedProjectAccess = { openable: new Set(), describable: new Set() };
  const db = tenantDb(trx, tenant);
  const listed = db.table('project_tasks')
    .where(whereProjectTaskOnUsersList(db, trx as Knex, listedUserId));
  db.tenantJoin(listed, 'project_phases', 'project_tasks.phase_id', 'project_phases.phase_id');
  const projectIds = (await listed.distinct('project_phases.project_id') as Array<{ project_id: string }>)
    .map((row) => row.project_id);
  if (projectIds.length === 0 || !await hasPermission(caller, 'project', 'read', trx)) return access;

  const projects = await db.table('projects').whereIn('project_id', projectIds).select('*');
  const decide = await createProjectReadDecider(trx, tenant, caller);
  for (const project of projects) {
    const { allowed, redactedFields } = await decide(project);
    if (!allowed || !projectReadableRecord('project', project, redactedFields)) continue;
    access.openable.add(project.project_id);
    if (isProjectTaskFieldReadable(redactedFields, 'description')
      && isProjectTaskFieldReadable(redactedFields, 'description_rich_text')) {
      access.describable.add(project.project_id);
    }
  }
  return access;
}
