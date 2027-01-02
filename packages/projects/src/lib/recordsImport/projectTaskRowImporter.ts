import { assertAssigneesInActorProjection } from '@alga-psa/authorization/recordCreateAuthorization';
import type { RecordsImportRowContext, RecordsImportRowImporter } from '@alga-psa/shared/lib/recordsImport/definition';
import { TAGS_NOT_PERMITTED, TAGS_NOT_SAVED, isPermissionDenied } from '@alga-psa/shared/lib/recordsImport/rowAccess';
import { RecordsImportRowError, type RecordsImportMessage } from '@alga-psa/shared/lib/recordsImport/types';
import { createProjectTask } from '@alga-psa/shared/lib/projects/projectTaskWriteCore';
import { associateCopiedTaskDescriptionImages } from '@alga-psa/shared/lib/taskDescriptionUploadSession';
import { writeTagCell } from '@alga-psa/tags/lib/tagWriteCore';
import ProjectTaskModel from '../../models/projectTask';
import { lockProjects } from '../projectLocks';
import type { ProjectTaskImportFileRow, ProjectTaskImportOptions } from './fields';
import { describeProjectTaskRowError, failRow, taskMessage } from './projectTaskImportMessages';
import { assertPriority, findOrCreatePhase, resolveStatus, writableProject } from './projectTaskImportReferences';
import { parseImportHoursToMinutes, resolveImportTaskDates } from './projectTaskImportRows';

async function writeTags({ trx, tenant, user }: RecordsImportRowContext, taskId: string, tags: string[]): Promise<RecordsImportMessage[]> {
  try {
    const target = { tenant, user, entityId: taskId, entityType: 'project_task' as const };
    return await writeTagCell(trx, target, tags.join(','), 'add') ? [] : [TAGS_NOT_SAVED];
  } catch (error) {
    if (isPermissionDenied(error)) throw new RecordsImportRowError(TAGS_NOT_PERMITTED);
    throw error;
  }
}

/** Agents besides the assignee. One who cannot be given the task is left out, and the row says so. */
async function addAgents({ trx, tenant }: RecordsImportRowContext, taskId: string, agentIds: string[]): Promise<RecordsImportMessage[]> {
  let refused = 0;
  for (const agentId of agentIds) {
    try {
      await trx.transaction((savepoint) => ProjectTaskModel.addTaskResource(savepoint, tenant, taskId, agentId));
    } catch (error) {
      if (!describeProjectTaskRowError(error)) throw error;
      refused += 1;
    }
  }
  return refused === 0 ? [] : [
    taskMessage('agentsNotAdded', `Additional agents who could not be added to the task: ${refused}`, { agents: refused }),
  ];
}

/** Tasks have nothing to recognise an existing one by, so every row creates one. */
export function createProjectTaskRowImporter(options: ProjectTaskImportOptions): RecordsImportRowImporter {
  return {
    async importRow(context, values) {
      const { trx, tenant, user } = context;
      const row = values as ProjectTaskImportFileRow;
      const name = row.task_name?.trim() || failRow('nameMissing', 'Task name is required');

      // Before anything is written, and for every row: access removed during a long import stops the rows that follow.
      const project = await writableProject(context, options.projectId);
      // Tagging locks the project, which has to be held before the locks that creating the task takes.
      if (row.tags?.length) await lockProjects(trx, tenant, [project.project_id]);
      const agentIds = (row.additional_agent_ids ?? []).filter((id) => id !== row.assigned_to);
      // Decides only for a user whose view of other people is limited; everyone else passes.
      await assertAssigneesInActorProjection(
        trx, { tenant, user, assigneeIds: [row.assigned_to, ...agentIds], kinds: ['client_technician'] }, 'this task to that person',
      );
      if (row.priority_id) await assertPriority(context, row.priority_id);
      const phase = await findOrCreatePhase(context, project, options, row.phase?.trim() || options.defaultPhaseName);
      const status = await resolveStatus(context, options, phase, row);

      const description = row.description?.trim() || null;
      const data = {
        task_name: name,
        description,
        description_rich_text: null,
        assigned_to: row.assigned_to || null,
        estimated_hours: parseImportHoursToMinutes(row.estimated_hours),
        ...resolveImportTaskDates(row),
        priority_id: row.priority_id || null,
        service_id: row.service_id || null,
        task_type_key: row.task_type?.trim() || 'task',
        project_status_mapping_id: status.mappingId,
      };
      const task = await createProjectTask(trx, tenant, { userId: user.user_id }, { phaseId: phase.phase_id, data }, {
        assignment: options.notifyAssignees ? 'publish' : 'none',
      });
      await associateCopiedTaskDescriptionImages(trx, tenant, user, task.task_id, { description });

      const warnings = [
        ...(row.tags?.length ? await writeTags(context, task.task_id, row.tags) : []),
        ...(row.assigned_to ? await addAgents(context, task.task_id, agentIds) : []),
      ];
      return { outcome: 'created', message: taskMessage('created', 'Task created'), warnings, recordId: task.task_id };
    },
    describeError: describeProjectTaskRowError,
  };
}
