import { assertAssigneesInActorProjection } from '@alga-psa/authorization/recordCreateAuthorization';
import { registerAfterCommit } from '@alga-psa/db';
import { publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import type { RecordsImportRowContext, RecordsImportRowImporter } from '@alga-psa/shared/lib/recordsImport/definition';
import { TAGS_NOT_PERMITTED, TAGS_NOT_SAVED, isPermissionDenied } from '@alga-psa/shared/lib/recordsImport/rowAccess';
import { RecordsImportRowError, type RecordsImportMessage } from '@alga-psa/shared/lib/recordsImport/types';
import { associateCopiedTaskDescriptionImages } from '@alga-psa/shared/lib/taskDescriptionUploadSession';
import { writeTagCell } from '@alga-psa/tags/lib/tagWriteCore';
import type { IProjectTask } from '@alga-psa/types';
import { buildProjectTaskAssignedPayload, buildProjectTaskCreatedPayload } from '@alga-psa/workflow-streams';
import ProjectTaskModel from '../../models/projectTask';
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

/** After the commit, so that whoever reads the task finds it, and a failed row announces nothing. */
function announce(
  { trx, tenant, user }: RecordsImportRowContext, { projectId, notifyAssignees }: ProjectTaskImportOptions, task: IProjectTask, status: string,
): void {
  const occurredAt = task.created_at instanceof Date ? task.created_at : new Date();
  const ctx = { tenantId: tenant, occurredAt, actor: { actorType: 'USER' as const, actorUserId: user.user_id } };
  registerAfterCommit(trx, () => publishWorkflowEvent({
    eventType: 'PROJECT_TASK_CREATED',
    ctx,
    payload: buildProjectTaskCreatedPayload({
      projectId,
      taskId: task.task_id,
      title: task.task_name,
      dueDate: task.due_date,
      status,
      createdByUserId: user.user_id,
      createdAt: occurredAt,
    }),
  }), `PROJECT_TASK_CREATED task=${task.task_id}`);
  const assignedToId = task.assigned_to;
  if (!notifyAssignees || !assignedToId) return;
  registerAfterCommit(trx, () => publishWorkflowEvent({
    eventType: 'PROJECT_TASK_ASSIGNED',
    ctx,
    payload: buildProjectTaskAssignedPayload({
      projectId,
      taskId: task.task_id,
      assignedToId,
      assignedToType: 'user',
      assignedByUserId: user.user_id,
      assignedByName: user.first_name && user.last_name ? `${user.first_name} ${user.last_name}` : undefined,
      assignedAt: occurredAt,
    }),
  }), `PROJECT_TASK_ASSIGNED task=${task.task_id}`);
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
      const agentIds = (row.additional_agent_ids ?? []).filter((id) => id !== row.assigned_to);
      // Decides only for a user whose view of other people is limited; everyone else passes.
      await assertAssigneesInActorProjection(
        trx, { tenant, user, assigneeIds: [row.assigned_to, ...agentIds], kinds: ['client_technician'] }, 'this task to that person',
      );
      if (row.priority_id) await assertPriority(context, row.priority_id);
      const phase = await findOrCreatePhase(context, project, options, row.phase?.trim() || options.defaultPhaseName);
      const status = await resolveStatus(context, options, phase, row);

      const description = row.description?.trim() || null;
      const task = await ProjectTaskModel.addTask(trx, tenant, phase.phase_id, {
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
      });
      await associateCopiedTaskDescriptionImages(trx, tenant, user, task.task_id, { description });

      const warnings = [
        ...(row.tags?.length ? await writeTags(context, task.task_id, row.tags) : []),
        ...(row.assigned_to ? await addAgents(context, task.task_id, agentIds) : []),
      ];
      announce(context, options, task, status.name);
      return { outcome: 'created', message: taskMessage('created', 'Task created'), warnings, recordId: task.task_id };
    },
    describeError: describeProjectTaskRowError,
  };
}
