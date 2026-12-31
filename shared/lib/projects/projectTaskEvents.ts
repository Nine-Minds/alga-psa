import type { Knex } from 'knex';
import { registerAfterCommit } from '@alga-psa/db';
import { publishEvent, publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import type { ProjectTaskChecklistChanges, ProjectTaskDeletedSnapshot } from '@alga-psa/event-schemas';
import type { IProjectTask } from '@alga-psa/types';
import {
  buildProjectTaskAssignedPayload,
  buildProjectTaskChecklistUpdatedPayload,
  buildProjectTaskCompletedPayload,
  buildProjectTaskCreatedPayload,
  buildProjectTaskDeletedPayload,
  buildProjectTaskStatusChangedPayload,
  buildProjectTaskUnassignedPayload,
  buildProjectTaskUpdatedPayload,
} from '../../workflow/streams/domainEventBuilders/projectTaskEventBuilders';
import { buildProjectTaskWebhookChanges, TRACKED_PROJECT_TASK_FIELDS } from './projectTaskChanges';

/**
 * Domain events for `project_tasks` and `task_checklist_items` writes. Only projectTaskWriteCore calls these: it reads the row before and after
 * the write, so what is announced is what was stored. Every publish waits for the owning transaction to commit.
 */

/** The workflow run that made a change and the workflows that led to it, oldest first. */
export type WorkflowProvenance = { workflowRunId: string; workflowLineage: string[] };

/**
 * Who made the change; null for writes with no user of this workspace behind them (inbound webhooks, side effects).
 * Workflow actions must set `workflow`: without it a workflow that reacts to task events can start itself forever.
 */
export type ProjectTaskActor = { userId: string; name?: string; workflow?: WorkflowProvenance } | null;

/** 'none' keeps assignment notices quiet when the task is a by-product (template apply, removing a user). */
export type AssignmentNotice = 'publish' | 'none';

export type ProjectTaskStatusInfo = { name: string; isClosed: boolean };

type Assignee = { type: 'user' | 'team'; id: string };

function assigneeOf(task: IProjectTask): Assignee | null {
  if (task.assigned_team_id) return { type: 'team', id: task.assigned_team_id };
  return task.assigned_to ? { type: 'user', id: task.assigned_to } : null;
}

/** The assignee this write put on the task. Setting a team also sets its lead as user; the team is the news. */
function newAssignee(before: IProjectTask, after: IProjectTask): Assignee | null {
  if (after.assigned_team_id && after.assigned_team_id !== before.assigned_team_id) {
    return { type: 'team', id: after.assigned_team_id };
  }
  return after.assigned_to && after.assigned_to !== before.assigned_to ? { type: 'user', id: after.assigned_to } : null;
}

function ctxFor(tenant: string, occurredAt: string, actor: ProjectTaskActor) {
  return {
    tenantId: tenant,
    occurredAt,
    ...(actor ? { actor: { actorType: 'USER' as const, actorUserId: actor.userId } } : {}),
  };
}

/** Names the workflow run behind the change, which the worker's trigger loop guard reads from the payload. */
function withProvenance<P extends object>(actor: ProjectTaskActor, payload: P): P {
  return { ...payload, ...actor?.workflow };
}

function isoOf(value: unknown): string {
  const date = value ? new Date(value as string | Date) : new Date();
  return (Number.isNaN(date.getTime()) ? new Date() : date).toISOString();
}

function queueAssigned(
  trx: Knex.Transaction,
  tenant: string,
  taskId: string,
  projectId: string,
  assignee: Assignee,
  actor: ProjectTaskActor,
  occurredAt: string,
): void {
  registerAfterCommit(
    trx,
    () =>
      publishWorkflowEvent({
        eventType: 'PROJECT_TASK_ASSIGNED',
        payload: withProvenance(actor, buildProjectTaskAssignedPayload({
          projectId,
          taskId,
          assignedToId: assignee.id,
          assignedToType: assignee.type,
          assignedByUserId: actor?.userId,
          assignedByName: actor?.name,
          assignedAt: occurredAt,
        })),
        ctx: ctxFor(tenant, occurredAt, actor),
      }),
    `PROJECT_TASK_ASSIGNED task=${taskId}`,
  );
}

export function queueTaskCreated(
  trx: Knex.Transaction,
  tenant: string,
  task: IProjectTask,
  projectId: string,
  actor: ProjectTaskActor,
  { status, assignment }: { status: ProjectTaskStatusInfo; assignment: AssignmentNotice },
): void {
  const occurredAt = isoOf(task.created_at);
  registerAfterCommit(
    trx,
    () =>
      publishWorkflowEvent({
        eventType: 'PROJECT_TASK_CREATED',
        payload: withProvenance(actor, buildProjectTaskCreatedPayload({
          projectId,
          taskId: task.task_id,
          title: task.task_name,
          dueDate: task.due_date,
          status: status.name,
          createdByUserId: actor?.userId,
          createdAt: occurredAt,
        })),
        ctx: ctxFor(tenant, occurredAt, actor),
      }),
    `PROJECT_TASK_CREATED task=${task.task_id}`,
  );

  const assignee = assigneeOf(task);
  if (assignee && assignment === 'publish') {
    queueAssigned(trx, tenant, task.task_id, projectId, assignee, actor, occurredAt);
  }
}

/**
 * One write, up to five events, in this order: UPDATED (any tracked field), ASSIGNED or UNASSIGNED, STATUS_CHANGED
 * and COMPLETED. Remapping a task to another mapping of the same status is an update, not a status change.
 */
export function queueTaskChanged(
  trx: Knex.Transaction,
  tenant: string,
  change: {
    before: IProjectTask;
    after: IProjectTask;
    projectId: string;
    actor: ProjectTaskActor;
    statusBefore: ProjectTaskStatusInfo;
    statusAfter: ProjectTaskStatusInfo;
    assignment: AssignmentNotice;
  },
): void {
  const { before, after, projectId, actor, statusBefore, statusAfter, assignment } = change;
  const taskId = after.task_id;
  const changes = buildProjectTaskWebhookChanges(before, after, TRACKED_PROJECT_TASK_FIELDS);
  if (Object.keys(changes).length === 0) return;

  const occurredAt = isoOf(after.updated_at);
  const ctx = ctxFor(tenant, occurredAt, actor);

  registerAfterCommit(
    trx,
    () =>
      publishWorkflowEvent({
        eventType: 'PROJECT_TASK_UPDATED',
        payload: withProvenance(actor, buildProjectTaskUpdatedPayload({
          projectId,
          phaseId: after.phase_id,
          taskId,
          userId: actor?.userId,
          updatedAt: occurredAt,
          changes,
        })),
        ctx,
      }),
    `PROJECT_TASK_UPDATED task=${taskId}`,
  );

  if (assignment === 'publish') {
    const assigned = newAssignee(before, after);
    const previous = assigneeOf(before);
    if (assigned) {
      queueAssigned(trx, tenant, taskId, projectId, assigned, actor, occurredAt);
    } else if (previous && !assigneeOf(after)) {
      registerAfterCommit(
        trx,
        () =>
          publishWorkflowEvent({
            eventType: 'PROJECT_TASK_UNASSIGNED',
            payload: withProvenance(actor, buildProjectTaskUnassignedPayload({
              projectId,
              taskId,
              previousAssignedToId: previous.id,
              previousAssignedToType: previous.type,
              unassignedByUserId: actor?.userId,
              unassignedAt: occurredAt,
            })),
            ctx,
          }),
        `PROJECT_TASK_UNASSIGNED task=${taskId}`,
      );
    }
  }

  const statusChanged =
    before.project_status_mapping_id !== after.project_status_mapping_id &&
    (statusBefore.name !== statusAfter.name || statusBefore.isClosed !== statusAfter.isClosed);
  if (!statusChanged) return;

  registerAfterCommit(
    trx,
    () =>
      publishWorkflowEvent({
        eventType: 'PROJECT_TASK_STATUS_CHANGED',
        payload: withProvenance(actor, buildProjectTaskStatusChangedPayload({
          projectId,
          taskId,
          previousStatus: statusBefore.name,
          newStatus: statusAfter.name,
          changedAt: occurredAt,
        })),
        ctx,
      }),
    `PROJECT_TASK_STATUS_CHANGED task=${taskId}`,
  );

  if (!statusBefore.isClosed && statusAfter.isClosed) {
    registerAfterCommit(
      trx,
      () =>
        publishWorkflowEvent({
          eventType: 'PROJECT_TASK_COMPLETED',
          payload: withProvenance(actor, buildProjectTaskCompletedPayload({
            projectId,
            taskId,
            completedByUserId: actor?.userId,
            completedAt: occurredAt,
          })),
          ctx,
        }),
      `PROJECT_TASK_COMPLETED task=${taskId}`,
    );
  }
}

/**
 * One event per write, naming the items it added, changed, completed and removed; silent when all four are empty.
 * Separate from PROJECT_TASK_UPDATED, so ticking a box does not start everything that listens to task edits.
 */
export function queueTaskChecklistChanged(
  trx: Knex.Transaction,
  tenant: string,
  task: Pick<IProjectTask, 'task_id' | 'phase_id'>,
  projectId: string,
  actor: ProjectTaskActor,
  checklist: ProjectTaskChecklistChanges,
): void {
  if (Object.values(checklist).every((ids) => ids.length === 0)) return;
  const occurredAt = new Date().toISOString();
  registerAfterCommit(
    trx,
    () =>
      publishWorkflowEvent({
        eventType: 'PROJECT_TASK_CHECKLIST_UPDATED',
        payload: withProvenance(actor, buildProjectTaskChecklistUpdatedPayload({
          projectId,
          taskId: task.task_id,
          phaseId: task.phase_id,
          updatedByUserId: actor?.userId,
          updatedAt: occurredAt,
          checklist,
        })),
        ctx: ctxFor(tenant, occurredAt, actor),
      }),
    `PROJECT_TASK_CHECKLIST_UPDATED task=${task.task_id}`,
  );
}

/** `snapshot` must be read before the row is deleted: subscribers cannot look the task up any more. */
export function queueTaskDeleted(
  trx: Knex.Transaction,
  tenant: string,
  snapshot: ProjectTaskDeletedSnapshot,
  actor: ProjectTaskActor,
): void {
  const payload = withProvenance(actor, buildProjectTaskDeletedPayload({ tenantId: tenant, task: snapshot, deletedByUserId: actor?.userId }));
  registerAfterCommit(
    trx,
    () => publishEvent({ eventType: 'PROJECT_TASK_DELETED', payload }),
    `PROJECT_TASK_DELETED task=${snapshot.taskId}`,
  );
}
