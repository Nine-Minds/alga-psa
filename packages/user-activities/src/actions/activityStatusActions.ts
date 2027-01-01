'use server';

import {
  ActivityType,
  Activity,
  type IUserWithRoles,
  isMspPrincipalUserType
} from "@alga-psa/types";
import { createTenantKnex, tenantDb } from "@alga-psa/db";
import { withAuth } from "@alga-psa/auth";
import { revalidatePath } from "next/cache";
import { withTransaction } from '@alga-psa/db';
import { Knex } from 'knex';
import {
  captureTicketTransitionSnapshot,
  publishTicketTransitionsAfterCommit,
} from '@shared/lib/tickets/ticketLifecycleEvents';
import { applyTicketPatch, TICKET_ACTIVITY_ACTOR, TICKET_ACTIVITY_SOURCE } from '@shared/lib/ticketActivity';
import { prepareTicketFieldPatch } from '@alga-psa/shared/lib/tickets/boardFieldRules';
import { assertTaskEditAllowed, assertTaskReadAllowed } from '@alga-psa/projects/lib/projectTaskWriteAuthorization';
import { moveProjectTaskStatus, updateProjectTask } from '@alga-psa/shared/lib/projects/projectTaskWriteCore';
import { publishTicketUpdate } from '@alga-psa/event-bus/ticket-live-updates';
import { assignTicketToUser, authorizeTicketUpdate } from '@alga-psa/shared/services/tickets/ticketAssigneeCore';
import { hasPermission } from '@alga-psa/authorization/rbac';
import { authorizeTicketRecordAccessConcealed } from '@alga-psa/authorization/ticketRecordAuthorization';
import {
  assertWorkflowTaskOpen,
  loadAuthorizedWorkflowTask,
  resolveWorkflowTaskSubject,
  updateAuthorizedWorkflowTask,
} from '@shared/workflow/persistence/workflowTaskAccess';
import { reassignWorkflowTaskInTransaction } from '../lib/workflowTaskReassignment';

function formatLiveUpdateDisplayName(user: any): string {
  return `${user?.first_name || ''} ${user?.last_name || ''}`.trim() || user?.username || 'Workflow';
}

// Schedule entries and time entries have their own access or approval rules, which these actions do not
// apply. They change neither and refuse both types as unsupported. Workflow tasks go through workflowTaskAccess.

/**
 * Project task writes here are for MSP staff, as ticket writes are. Each action asks before it looks anything up.
 * The project board's own actions and the checks they share with this file are not affected.
 */
function assertStaffTaskWrite(user: { user_type?: string | null }): void {
  if (!isMspPrincipalUserType(user.user_type)) throw new Error('Permission denied: Cannot update project');
}

/** Priority and assignee edits, under the same checks as the project board. */
async function editProjectTask(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  taskId: string,
  patch: { priority_id: string } | { assigned_to: string }
): Promise<void> {
  await assertTaskEditAllowed(trx, tenant, user, taskId, patch);
  await updateProjectTask(trx, tenant, { userId: user.user_id }, { taskId, patch });
}

/** Load a workflow task for a change, or refuse as if it did not exist. */
async function lockWorkflowTask(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  taskId: string
) {
  const subject = await resolveWorkflowTaskSubject(trx, tenant, user);
  return loadAuthorizedWorkflowTask<any>(trx, tenant, subject, taskId, { forUpdate: true });
}

/** Closing is the only status change these pickers may make to a workflow task. */
async function closeWorkflowTask(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  taskId: string,
  status: string
): Promise<void> {
  const task = await lockWorkflowTask(trx, tenant, user, taskId);
  if (status !== 'completed' && status !== 'cancelled') {
    throw new Error(`Invalid workflow task status '${status}'`);
  }
  assertWorkflowTaskOpen(task, status);
  await updateAuthorizedWorkflowTask(trx, tenant, task, {
    status,
    ...(status === 'completed' ? { completed_at: new Date(), completed_by: user.user_id } : {}),
  });
}

/**
 * Server action to update the status of an activity
 *
 * @param activityId The ID of the activity to update
 * @param activityType The type of the activity
 * @param newStatus The new status to set
 * @returns Promise resolving to a boolean indicating success
 */
export const updateActivityStatus = withAuth(async (
  user,
  { tenant },
  activityId: string,
  activityType: ActivityType,
  newStatus: string
): Promise<boolean> => {
  try {
    const { knex: db } = await createTenantKnex();

    // Update the status based on the activity type
    await withTransaction(db, async (trx: Knex.Transaction) => {
      const scopedDb = tenantDb(trx, tenant);
      const tenantScopedTable = (table: string) => scopedDb.table(table);

      switch (activityType) {
        case ActivityType.PROJECT_TASK:
          assertStaffTaskWrite(user);
          // The name counts only among the statuses this task can have.
          const statusOption = (await loadProjectTaskStatusOptions(trx, tenant, activityId))
            .find((option) => option.name === newStatus);

          if (!statusOption) {
            throw new Error(`Status '${newStatus}' not found for project tasks`);
          }

          await assertTaskEditAllowed(trx, tenant, user as IUserWithRoles, activityId, { project_status_mapping_id: statusOption.id });
          await moveProjectTaskStatus(trx, tenant, { userId: user.user_id }, {
            taskId: activityId,
            statusMappingId: statusOption.id,
            keepPlace: true,
          });
          break;
          
        case ActivityType.TICKET:
          await authorizeTicketUpdate(trx, { tenant, user: user as IUserWithRoles, ticketId: activityId });
          // For tickets, we need to get the status ID
          const status = await tenantScopedTable("statuses")
            .where("name", newStatus)
            .select("status_id")
            .first();
            
          if (!status) {
            throw new Error(`Status '${newStatus}' not found for tickets`);
          }
          
          // LEVERAGE: pattern ticket-status-write — applyTicketPatch spreads the status clock patch
          await applyTicketPatch(trx, {
            tenant,
            ticketId: activityId,
            patch: { status_id: status.status_id },
            actor: { actorType: TICKET_ACTIVITY_ACTOR.USER, userId: user.user_id },
            source: TICKET_ACTIVITY_SOURCE.UI,
          });
          break;
          
        case ActivityType.WORKFLOW_TASK:
          await closeWorkflowTask(trx, tenant, user as IUserWithRoles, activityId, newStatus);
          break;
          
        default:
          throw new Error(`Status update not supported for activity type: ${activityType}`);
      }
    });

    if (activityType === ActivityType.TICKET) {
      await publishTicketUpdate({
        tenantId: tenant,
        ticketId: activityId,
        updatedFields: ['status_id'],
        updatedBy: {
          userId: user?.user_id ?? 'workflow',
          displayName: formatLiveUpdateDisplayName(user),
        },
        updatedAt: new Date().toISOString(),
      });
    }

    // Revalidate the activities path to refresh the data
    revalidatePath('/activities');
    
    return true;
  } catch (error) {
    console.error(`Error updating activity status (${activityId}, ${activityType}, ${newStatus}):`, error);
    throw error;
  }
});

/**
 * Server action to update the status of an activity by status ID.
 * Used by the inline status picker which already has the status ID available.
 *
 * For tickets: statusId is tickets.status_id (from statuses table)
 * For project tasks: statusId is project_status_mappings.project_status_mapping_id
 * For workflow tasks: statusId is 'completed' or 'cancelled'
 *
 * @param activityId The ID of the activity to update
 * @param activityType The type of the activity
 * @param statusId The status/mapping ID to set
 */
export const updateActivityStatusById = withAuth(async (
  user,
  { tenant },
  activityId: string,
  activityType: ActivityType,
  statusId: string
): Promise<boolean> => {
  try {
    const { knex: db } = await createTenantKnex();

    await withTransaction(db, async (trx: Knex.Transaction) => {
      const tenantScopedTable = (table: string) => tenantDb(trx, tenant).table(table);

      switch (activityType) {
        case ActivityType.TICKET: {
          await authorizeTicketUpdate(trx, { tenant, user: user as IUserWithRoles, ticketId: activityId });
          const transitionBefore = await captureTicketTransitionSnapshot(trx, tenant, activityId);
          // LEVERAGE: pattern ticket-status-write — applyTicketPatch spreads the status clock patch
          const patched = await applyTicketPatch(trx, {
            tenant,
            ticketId: activityId,
            patch: { status_id: statusId },
            actor: { actorType: TICKET_ACTIVITY_ACTOR.USER, userId: user.user_id },
            source: TICKET_ACTIVITY_SOURCE.UI,
          });
          const updatedRows = patched ? 1 : 0;
          await publishTicketTransitionsAfterCommit(trx, {
            tenant,
            before: transitionBefore,
            actorUserId: user?.user_id,
          });
          return updatedRows;
        }

        case ActivityType.PROJECT_TASK:
          assertStaffTaskWrite(user);
          await assertTaskEditAllowed(trx, tenant, user as IUserWithRoles, activityId, { project_status_mapping_id: statusId });
          return await moveProjectTaskStatus(trx, tenant, { userId: user.user_id }, {
            taskId: activityId,
            statusMappingId: statusId,
            keepPlace: true,
          });

        case ActivityType.WORKFLOW_TASK:
          return await closeWorkflowTask(trx, tenant, user as IUserWithRoles, activityId, statusId);

        default:
          throw new Error(`Status update by ID not supported for activity type: ${activityType}`);
      }
    });

    if (activityType === ActivityType.TICKET) {
      await publishTicketUpdate({
        tenantId: tenant,
        ticketId: activityId,
        updatedFields: ['status_id'],
        updatedBy: {
          userId: user?.user_id ?? 'workflow',
          displayName: formatLiveUpdateDisplayName(user),
        },
        updatedAt: new Date().toISOString(),
      });
    }

    revalidatePath('/activities');
    return true;
  } catch (error) {
    console.error(`Error updating activity status by ID (${activityId}, ${activityType}, ${statusId}):`, error);
    throw error;
  }
});

/** The statuses a task can have: its phase's own, or else its project's defaults. */
async function loadProjectTaskStatusOptions(
  trx: Knex.Transaction,
  tenant: string,
  taskId: string
): Promise<ActivityStatusOption[]> {
  const scopedDb = tenantDb(trx, tenant);
  const tenantScopedTable = (table: string) => scopedDb.table(table);

  // Need the task's project and phase to scope mappings correctly
  const task = await tenantScopedTable("project_tasks")
    .modify((queryBuilder) => {
      scopedDb.tenantJoin(
        queryBuilder,
        "project_phases",
        "project_tasks.phase_id",
        "project_phases.phase_id",
        { type: "left" }
      );
    })
    .where("project_tasks.task_id", taskId)
    .select(
      "project_phases.project_id as project_id",
      "project_tasks.phase_id as phase_id"
    )
    .first();

  if (!task) return [];

  // First, check for phase-specific mappings
  const phaseMappings = await scopedDb.table("project_status_mappings as psm")
    .modify((queryBuilder) => {
      scopedDb.tenantJoin(
        queryBuilder,
        "statuses as s",
        "psm.status_id",
        "s.status_id",
        { type: "left" }
      );
      scopedDb.tenantJoin(
        queryBuilder,
        "standard_statuses as ss",
        "psm.standard_status_id",
        "ss.standard_status_id",
        { type: "left" }
      );
    })
    .where("psm.project_id", task.project_id)
    .where("psm.phase_id", task.phase_id)
    .select(
      "psm.project_status_mapping_id as id",
      trx.raw(
        "COALESCE(psm.custom_name, s.name, ss.name, psm.project_status_mapping_id::text) as name"
      ),
      trx.raw("COALESCE(s.is_closed, ss.is_closed, false) as is_closed"),
      "psm.display_order as order_number"
    )
    .orderBy("psm.display_order");

  if (phaseMappings.length > 0) {
    return phaseMappings.map((m: any) => ({
      id: m.id,
      name: m.name,
      isClosed: !!m.is_closed,
      orderNumber: m.order_number ?? undefined,
    }));
  }

  // Fall back to project-default mappings (phase_id IS NULL)
  const projectMappings = await scopedDb.table("project_status_mappings as psm")
    .modify((queryBuilder) => {
      scopedDb.tenantJoin(
        queryBuilder,
        "statuses as s",
        "psm.status_id",
        "s.status_id",
        { type: "left" }
      );
      scopedDb.tenantJoin(
        queryBuilder,
        "standard_statuses as ss",
        "psm.standard_status_id",
        "ss.standard_status_id",
        { type: "left" }
      );
    })
    .where("psm.project_id", task.project_id)
    .whereNull("psm.phase_id")
    .select(
      "psm.project_status_mapping_id as id",
      trx.raw(
        "COALESCE(psm.custom_name, s.name, ss.name, psm.project_status_mapping_id::text) as name"
      ),
      trx.raw("COALESCE(s.is_closed, ss.is_closed, false) as is_closed"),
      "psm.display_order as order_number"
    )
    .orderBy("psm.display_order");

  return projectMappings.map((m: any) => ({
    id: m.id,
    name: m.name,
    isClosed: !!m.is_closed,
    orderNumber: m.order_number ?? undefined,
  }));
}

/**
 * Server action to fetch the statuses available for a given activity.
 * Returns a list of { id, name, isClosed } suitable for the inline status picker.
 *
 * For tickets: fetches ticket statuses scoped to the ticket's board
 * For project tasks: fetches project_status_mappings for the task's project (phase-scoped if custom)
 */
export interface ActivityStatusOption {
  id: string;
  name: string;
  isClosed: boolean;
  orderNumber?: number;
}

export const getActivityStatusOptions = withAuth(async (
  user,
  { tenant },
  activityId: string,
  activityType: ActivityType
): Promise<ActivityStatusOption[]> => {
  const { knex: db } = await createTenantKnex();

  return await withTransaction(db, async (trx: Knex.Transaction) => {
    const scopedDb = tenantDb(trx, tenant);
    const tenantScopedTable = (table: string) => scopedDb.table(table);

    if (activityType === ActivityType.TICKET) {
      if (!(await hasPermission({ ...user, tenant }, 'ticket', 'read', trx))) return [];

      let ticket;
      try {
        ticket = await authorizeTicketRecordAccessConcealed({
          trx, tenant, user: user as IUserWithRoles, ticketId: activityId, action: 'read', conceal: 'all',
        });
      } catch (error) {
        return noOptionsWhenRefused(error);
      }
      const boardId = ticket.board_id;

      const statuses = await tenantScopedTable("statuses")
        .where("status_type", "ticket")
        .modify((qb) => {
          if (boardId) qb.andWhere("board_id", boardId);
        })
        .select("status_id", "name", "is_closed", "order_number")
        .orderBy("order_number");

      return statuses.map((s: any) => ({
        id: s.status_id,
        name: s.name,
        isClosed: !!s.is_closed,
        orderNumber: s.order_number ?? undefined,
      }));
    }

    if (activityType === ActivityType.PROJECT_TASK) {
      try {
        await assertTaskReadAllowed(trx, tenant, user as IUserWithRoles, activityId);
      } catch (error) {
        return noOptionsWhenRefused(error);
      }
      return loadProjectTaskStatusOptions(trx, tenant, activityId);
    }

    // Other activity types don't support inline status editing yet
    return [];
  });
});

/** The refusals of the two read checks. Anything else is a failure and must reach the caller. */
const STATUS_OPTION_REFUSALS = new Set([
  'Ticket not found',
  'Permission denied: Cannot access ticket',
  'Task not found',
  'Project not found',
  'Permission denied: Cannot read project',
]);

function noOptionsWhenRefused(error: unknown): ActivityStatusOption[] {
  if (error instanceof Error && STATUS_OPTION_REFUSALS.has(error.message)) return [];
  throw error;
}

/**
 * R3/R5/R6 for the inline priority picker: the chosen priority has to fit the ticket's board, and
 * the picker's user sees the refusal. The shared patch rule answers it, so the Activities grid
 * applies the same rule as the ticket form — including D5, which clears Impact and Urgency when a
 * priority is changed directly on an assessed ITIL ticket. Nothing else about the ticket is
 * touched (R5).
 */
async function resolveTicketPriorityWrite(
  trx: Knex.Transaction,
  tenant: string,
  ticketId: string,
  priorityId: string
): Promise<{ priority_id?: string | null; itil_impact?: number | null; itil_urgency?: number | null }> {
  const ticket = await tenantDb(trx, tenant).table('tickets')
    .where({ ticket_id: ticketId })
    .first('board_id', 'priority_id', 'itil_impact', 'itil_urgency');
  if (!ticket) {
    throw new Error('Ticket not found');
  }

  const patch: { priority_id?: string | null; itil_impact?: number | null; itil_urgency?: number | null } = {
    priority_id: priorityId,
  };
  const [problem] = await prepareTicketFieldPatch(trx, tenant, ticket, patch, 'refuse');
  if (problem) {
    throw new Error(problem.message);
  }
  return patch;
}

/**
 * Server action to update the priority of an activity
 *
 * @param activityId The ID of the activity to update
 * @param activityType The type of the activity
 * @param newPriority The new priority to set
 * @returns Promise resolving to a boolean indicating success
 */
export const updateActivityPriority = withAuth(async (
  user,
  { tenant },
  activityId: string,
  activityType: ActivityType,
  newPriority: string
): Promise<boolean> => {
  try {
    const { knex: db } = await createTenantKnex();

    // Update the priority based on the activity type
    await withTransaction(db, async (trx: Knex.Transaction) => {
      const tenantScopedTable = (table: string) => tenantDb(trx, tenant).table(table);

      switch (activityType) {
        case ActivityType.TICKET:
          await authorizeTicketUpdate(trx, { tenant, user: user as IUserWithRoles, ticketId: activityId });
          // For tickets, we need to get the priority ID
          const ticketPriority = await tenantScopedTable("priorities")
            .where("priority_name", newPriority)
            .where("item_type", "ticket")
            .select("priority_id")
            .first();

          if (!ticketPriority) {
            throw new Error(`Priority '${newPriority}' not found for tickets`);
          }

          await applyTicketPatch(trx, {
            tenant,
            ticketId: activityId,
            patch: { ...(await resolveTicketPriorityWrite(trx, tenant, activityId, ticketPriority.priority_id)) },
            actor: { actorType: TICKET_ACTIVITY_ACTOR.USER, userId: user.user_id },
            source: TICKET_ACTIVITY_SOURCE.UI,
          });
          break;

        case ActivityType.PROJECT_TASK:
          assertStaffTaskWrite(user);
          // For project tasks, we need to get the priority ID
          const projectTaskPriority = await tenantScopedTable("priorities")
            .where("priority_name", newPriority)
            .where("item_type", "project_task")
            .select("priority_id")
            .first();

          if (!projectTaskPriority) {
            throw new Error(`Priority '${newPriority}' not found for project tasks`);
          }

          await editProjectTask(trx, tenant, user as IUserWithRoles, activityId, { priority_id: projectTaskPriority.priority_id });
          break;

        case ActivityType.WORKFLOW_TASK:
          await updateAuthorizedWorkflowTask(
            trx,
            tenant,
            await lockWorkflowTask(trx, tenant, user as IUserWithRoles, activityId),
            { priority: newPriority }
          );
          break;

        default:
          throw new Error(`Priority update not supported for activity type: ${activityType}`);
      }
    });

    if (activityType === ActivityType.TICKET) {
      await publishTicketUpdate({
        tenantId: tenant,
        ticketId: activityId,
        updatedFields: ['priority_id'],
        updatedBy: {
          userId: user?.user_id ?? 'workflow',
          displayName: formatLiveUpdateDisplayName(user),
        },
        updatedAt: new Date().toISOString(),
      });
    }

    // Revalidate the activities path to refresh the data
    revalidatePath('/activities');

    return true;
  } catch (error) {
    console.error(`Error updating activity priority (${activityId}, ${activityType}, ${newPriority}):`, error);
    throw error;
  }
});

/**
 * Server action to update the priority of an activity by priority ID.
 * Used by the inline priority picker which has the priority_id available directly.
 *
 * @param activityId The ID of the activity to update
 * @param activityType The type of the activity
 * @param priorityId The priority ID to set (from the priorities table)
 * @returns Promise resolving to a boolean indicating success
 */
export const updateActivityPriorityById = withAuth(async (
  user,
  { tenant },
  activityId: string,
  activityType: ActivityType,
  priorityId: string
): Promise<boolean> => {
  try {
    const { knex: db } = await createTenantKnex();

    await withTransaction(db, async (trx: Knex.Transaction) => {
      const tenantScopedTable = (table: string) => tenantDb(trx, tenant).table(table);

      switch (activityType) {
        case ActivityType.TICKET:
          await authorizeTicketUpdate(trx, { tenant, user: user as IUserWithRoles, ticketId: activityId });
          await applyTicketPatch(trx, {
            tenant,
            ticketId: activityId,
            patch: { ...(await resolveTicketPriorityWrite(trx, tenant, activityId, priorityId)) },
            actor: { actorType: TICKET_ACTIVITY_ACTOR.USER, userId: user.user_id },
            source: TICKET_ACTIVITY_SOURCE.UI,
          });
          break;

        case ActivityType.PROJECT_TASK:
          assertStaffTaskWrite(user);
          await editProjectTask(trx, tenant, user as IUserWithRoles, activityId, { priority_id: priorityId });
          break;

        default:
          throw new Error(`Priority update by ID not supported for activity type: ${activityType}`);
      }
    });

    if (activityType === ActivityType.TICKET) {
      await publishTicketUpdate({
        tenantId: tenant,
        ticketId: activityId,
        updatedFields: ['priority_id'],
        updatedBy: {
          userId: user?.user_id ?? 'workflow',
          displayName: formatLiveUpdateDisplayName(user),
        },
        updatedAt: new Date().toISOString(),
      });
    }

    revalidatePath('/activities');
    return true;
  } catch (error) {
    console.error(`Error updating activity priority by ID (${activityId}, ${activityType}, ${priorityId}):`, error);
    throw error;
  }
});

/**
 * Server action to reassign an activity to a different user
 *
 * @param activityId The ID of the activity to reassign
 * @param activityType The type of the activity
 * @param newAssigneeId The ID of the user to assign the activity to
 * @returns Promise resolving to a boolean indicating success
 */
export const reassignActivity = withAuth(async (
  user,
  { tenant },
  activityId: string,
  activityType: ActivityType,
  newAssigneeId: string
): Promise<boolean> => {
  try {
    const { knex: db } = await createTenantKnex();

    // Update the assignee based on the activity type
    await withTransaction(db, async (trx: Knex.Transaction) => {
      switch (activityType) {
        case ActivityType.PROJECT_TASK:
          assertStaffTaskWrite(user);
          await editProjectTask(trx, tenant, user as IUserWithRoles, activityId, { assigned_to: newAssigneeId });
          break;

        case ActivityType.TICKET:
          await assignTicketToUser(trx, {
            tenant, user: user as IUserWithRoles, ticketId: activityId, assigneeUserId: newAssigneeId,
          });
          break;

        case ActivityType.WORKFLOW_TASK:
          await reassignWorkflowTaskInTransaction(trx, tenant, user as IUserWithRoles, activityId, newAssigneeId);
          break;
          
        default:
          throw new Error(`Reassignment not supported for activity type: ${activityType}`);
      }
    });

    if (activityType === ActivityType.TICKET) {
      await publishTicketUpdate({
        tenantId: tenant,
        ticketId: activityId,
        updatedFields: ['assigned_to'],
        updatedBy: {
          userId: user?.user_id ?? 'workflow',
          displayName: formatLiveUpdateDisplayName(user),
        },
        updatedAt: new Date().toISOString(),
      });
    }

    // Revalidate the activities path to refresh the data
    revalidatePath('/activities');
    
    return true;
  } catch (error) {
    console.error(`Error reassigning activity (${activityId}, ${activityType}, ${newAssigneeId}):`, error);
    throw error;
  }
});
