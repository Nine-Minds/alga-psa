import type { Knex } from 'knex';
import { projectTaskTagsHidden, type IUserWithRoles, type IProjectTask } from '@alga-psa/types';
import { loadAuthorizedProjectPhasesByIds } from './projectPhaseReadProjection';
import { loadAuthorizedProjectTasks } from './projectTaskReadProjection';
import { loadAuthorizedProjectProjections } from './projectReadProjection';
import { coManagedColumnHidden, projectStatusesHidden } from '@alga-psa/co-managed/projectFieldMask';

export interface ProjectTaskActivityIdentity { taskId: string; projectId: string }
export interface AuthorizedProjectTaskActivity {
  task: IProjectTask & { assigned_to_name: string | null; project_id: string };
  projectName: string | null;
  projectIsClosed: boolean;
  clientId: string | null;
  clientName: string | null;
  phaseName: string | null;
  statusName: string | null;
  isClosed: boolean;
  priorityName: string | null;
  priorityColor: string | null;
  statusColor: string | null;
  /** True when the task's status is redacted, so callers must not present a fabricated status. */
  statusHidden: boolean;
  /** True when this project's tag collection is redacted, so task-tag membership must not be used as a filter signal. */
  taskTagsHidden: boolean;
}

/**
 * Resolve candidate identities first, then read through the shared project loader: it decides each project once from
 * its identity columns and loads masked projections for the allowed ones only, so a denied project's data is never
 * loaded. Tasks and phases are then read masked with that project's redaction set.
 */
export async function loadAuthorizedProjectTaskActivities(
  trx: Knex.Transaction,
  tenant: string,
  reader: IUserWithRoles,
  identities: ProjectTaskActivityIdentity[],
): Promise<AuthorizedProjectTaskActivity[]> {
  const taskIdsByProject = new Map<string, string[]>();
  for (const { projectId, taskId } of identities) {
    const ids = taskIdsByProject.get(projectId) ?? [];
    ids.push(taskId);
    taskIdsByProject.set(projectId, ids);
  }
  const authorized = await loadAuthorizedProjectProjections(trx, tenant, reader, [...taskIdsByProject.keys()]);

  const output: AuthorizedProjectTaskActivity[] = [];
  for (const { project, redactedFields } of authorized) {
    const projectId = project.project_id;
    const taskIds = taskIdsByProject.get(projectId) ?? [];
    const tasks = await loadAuthorizedProjectTasks(trx, tenant, projectId, redactedFields, taskIds);
    const taskTagsHidden = projectTaskTagsHidden(redactedFields);
    const statusHidden = projectStatusesHidden(redactedFields);
    // One masked statement per project, not one per task.
    const phases = await loadAuthorizedProjectPhasesByIds(
      trx, tenant, projectId, tasks.map((task) => task.phase_id as string), redactedFields,
    );
    for (const task of tasks) {
      const phase = task.phase_id ? phases.get(task.phase_id) ?? null : null;
      const phaseName = phase?.project_id === projectId ? phase.phase_name : null;
      output.push({
        task, projectName: project.project_name ?? null,
        projectIsClosed: Boolean(project.is_closed),
        clientId: coManagedColumnHidden(redactedFields, 'projects', 'client_id') ? null : project.client_id ?? null,
        clientName: coManagedColumnHidden(redactedFields, 'projects', 'client_id') ? null : project.client_name ?? null,
        phaseName,
        statusName: task.status_name ?? null,
        isClosed: Boolean(task.is_closed),
        priorityName: task.priority_name ?? null,
        priorityColor: task.priority_color ?? null,
        statusColor: task.status_color ?? null,
        statusHidden,
        taskTagsHidden,
      });
    }
  }
  return output;
}
