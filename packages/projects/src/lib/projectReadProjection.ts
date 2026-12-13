import type { Knex } from 'knex';
import type { IProject, IUserWithRoles } from '@alga-psa/types';
import { projectReadableRecord } from '@alga-psa/authorization/recordProjection';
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
  const allowed = decisions.filter((entry) => entry.allowed && entry.project.project_id);
  const groups = new Map<string, { redactedFields: string[]; ids: string[] }>();
  for (const { project, redactedFields } of allowed) {
    const id = project.project_id!;
    const fields = Array.from(new Set([...redactedFields, ...(callerRedactions[id] ?? [])])).sort();
    const key = JSON.stringify(fields);
    const group = groups.get(key) ?? { redactedFields: fields, ids: [] };
    group.ids.push(id);
    groups.set(key, group);
  }

  const projections: IProject[] = [];
  for (const group of groups.values()) {
    projections.push(...(group.redactedFields.length === 0
      ? await ProjectModel.getByIds(trx, tenant, group.ids)
      // A row whose identity the redactions hide is dropped, never returned with its identity NULLed.
      : (await ProjectModel.getMaskedByIds(trx, tenant, group.ids, group.redactedFields))
        .filter((row) => projectReadableRecord('project', row, group.redactedFields) !== null)));
  }
  const byId = new Map(projections.map((project) => [project.project_id, project] as const));
  const redactionsById = new Map(allowed.map(({ project, redactedFields }) => [
    project.project_id!, Array.from(new Set([...redactedFields, ...(callerRedactions[project.project_id!] ?? [])])),
  ]));
  return ids.flatMap((id) => {
    const project = byId.get(id);
    const redactedFields = redactionsById.get(id);
    return project && redactedFields ? [{ project, redactedFields }] : [];
  });
}
