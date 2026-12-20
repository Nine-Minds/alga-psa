import type { Knex } from 'knex';
import type { IProject, IUserWithRoles } from '@alga-psa/types';
import { projectIdentityHidden } from '@alga-psa/authorization/recordProjection';
import { projectHiddenEditFields } from '@alga-psa/co-managed/projectFieldMask';
import ProjectModel from '../models/project';
import { authorizeProjectsByIds } from '@alga-psa/authorization/projectReadAuthorization';

/**
 * The one loader for project rows that leave a read surface. It decides each project from its identity columns only,
 * groups the allowed ids by redaction set, and loads each group through `ProjectModel.getMaskedByIds`, which NULLs
 * every hidden column in the SELECT from a fail-closed column allow-list. Denied projects are omitted, as is a project
 * whose identity the redactions hide. A caller's own redaction hint is unioned with the kernel's, so it can only hide
 * more. Results keep the order of `projectIds`, each with the redaction set that applied to it.
 */
export async function loadAuthorizedProjectProjections(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  projectIds: string[],
  callerRedactions: Record<string, string[]> = {}
): Promise<Array<{ project: IProject; redactedFields: string[] }>> {
  const ids = Array.from(new Set(projectIds.filter((id) => typeof id === 'string' && id.length > 0)));
  if (ids.length === 0) return [];

  const decisions = await authorizeProjectsByIds(trx, tenant, user, ids);
  const groups = new Map<string, { redactedFields: string[]; ids: string[] }>();
  for (const { project, redactedFields, allowed } of decisions) {
    if (!allowed || !project.project_id) continue;
    const id = project.project_id!;
    const fields = Array.from(new Set([...redactedFields, ...(callerRedactions[id] ?? [])])).sort();
    if (projectIdentityHidden(fields)) continue;
    const key = JSON.stringify(fields);
    const group = groups.get(key) ?? { redactedFields: fields, ids: [] };
    group.ids.push(id);
    groups.set(key, group);
  }

  const byId = new Map<string, { project: IProject; redactedFields: string[] }>();
  for (const { ids: groupIds, redactedFields } of groups.values()) {
    const projects = redactedFields.length
      ? await ProjectModel.getMaskedByIds(trx, tenant, groupIds, redactedFields)
      : await ProjectModel.getByIds(trx, tenant, groupIds);
    const hiddenEditFields = redactedFields.length ? [...projectHiddenEditFields(redactedFields)] : [];
    for (const project of projects) {
      byId.set(project.project_id, {
        project: hiddenEditFields.length ? { ...project, hiddenEditFields } : project,
        redactedFields,
      });
    }
  }
  return ids.flatMap((id) => byId.get(id) ?? []);
}
