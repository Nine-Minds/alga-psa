'use server';

import { resolveMeetingDocumentBrowserActor } from '@alga-psa/auth/lib/meetingDocumentActor';
import { associateCopiedTaskDescriptionImages, lockTaskDescriptionSession, commitTaskDescriptionImages, validateTaskDescriptionImageReferences, type TaskDescriptionUploadScope } from '@shared/lib/taskDescriptionUploadSession';
import { assertHumanWorkAssignee } from '@alga-psa/shared/lib/humanWork/assertHumanWorkAssignee';
import type { WorkflowCatalogEventType } from '@alga-psa/event-schemas';
import { Knex } from 'knex';
import { releaseStagingForTask } from '@alga-psa/inventory/lib';
import ProjectTaskModel from '../models/projectTask';
import ProjectModel from '@alga-psa/projects/models/project';
import TaskTypeModel from '../models/taskType';
import TaskDependencyModel from '../models/taskDependency';
// Aliased on purpose: inside a withTransaction callback only the destructured
// projectEventsAfterCommit(trx) names may publish; a mismatched destructure then fails to compile.
import { publishEvent as publishEventNow, publishWorkflowEvent as publishWorkflowEventNow } from '@alga-psa/event-bus/publishers';
import type {
  DependencyType,
  ICustomTaskType,
  IProject,
  IProjectPhase,
  IProjectStatusMapping,
  IProjectTask,
  IProjectTaskDependency,
  IProjectTicketLink,
  IProjectTicketLinkWithDetails,
  ITicketLinkedTask,
  ITag,
  ITaskChecklistItem,
  ITaskType,
  IUser,
  IUserWithRoles,
  ProjectServiceSource,
  ProjectStatus,
} from '@alga-psa/types';
import { resolveEffectiveServiceSource } from '@alga-psa/core';
import { revalidatePath } from 'next/cache';
import {
  bulkApplyTagsToEntities,
  findTagsByEntityIds,
} from '@alga-psa/tags/actions/tagActions';
import { isTagActionError } from '@alga-psa/tags/actions/tagActionErrors';
import { localizeActionError, withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { validateArray, validateData } from '@alga-psa/validation';
import { createTenantKnex, tenantDb, withTransaction, registerAfterCommit } from '@alga-psa/db';
import { omit } from 'lodash';
import { getScopedProjectStatusMappings, ProjectStatusMappingDetails } from '../lib/projectStatusMappingUtils';
import {
    createTaskInputSchema,
    updateTaskSchema,
    createChecklistItemSchema,
    updateChecklistItemSchema,
    updateTaskDependencySchema,
} from '../schemas/project.schemas';
import { OrderingService } from '../lib/orderingUtils';
import { buildProjectTaskWebhookChanges } from '../lib/projectTaskWebhookChanges';
import { applyTicketLinkRestriction } from '../lib/taskTicketMapping';
import { repairTaskOrderKeys } from '../services/projectOrderingService';
import {
  buildProjectTaskAssignedPayload,
  buildProjectTaskCompletedPayload,
  buildProjectTaskCreatedPayload,
  buildProjectTaskDependencyBlockedPayload,
  buildProjectTaskDependencyUnblockedPayload,
  buildProjectTaskStatusChangedPayload,
  buildProjectTaskUpdatedPayload,
  buildProjectTaskAdditionalAgentAssignedPayload,
} from '@alga-psa/workflow-streams';
import {
  authorizeProjectsByIds,
  createProjectMutationAuthorizer,
  createProjectReadAuthorizer,
} from '../lib/projectReadAuthorization';
import { projectIdentityHidden } from '@alga-psa/authorization/recordProjection';
import { coManagedProjectFamilyMask, projectStatusesHidden } from '@alga-psa/co-managed/projectFieldMask';
import { loadAuthorizedProjectTasks, projectTaskHiddenFields } from '../lib/projectTaskReadProjection';
import { MOVE_TASK_NUMBERING_PERMISSION_KEY } from '../lib/projectTaskMoveErrors';
import { projectTaskRelatedReadMask } from '../lib/projectTaskRelatedRead';
import { loadAuthorizedProjectPhase, loadAuthorizedProjectPhases } from '../lib/projectPhaseReadProjection';
import { projectFamilyRow } from '../lib/projectFamilyProjection';
import { assertTaskFieldsWritable, assertTaskAssigneesInActorProjection, assertTaskWriteAllowedOnProject, assertTaskWritePermission } from '../lib/projectTaskWriteAuthorization';
import { assertProjectChildFieldsWritable, isProjectChildFieldRedacted, isProjectFieldRedacted, isWholeProjectRedacted } from '../lib/projectReadProjection';
import { assertResourceOperationOpen } from '@alga-psa/authorization/recordCreateAuthorization';
import {
  actionError,
  actionErrorFromValidationIssue,
  isActionMessageError,
  isActionPermissionError,
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';

export type ProjectTaskActionError = ActionMessageError | ActionPermissionError;

const EXPECTED_PROJECT_TASK_ERROR_PREFIXES = [
    'All tasks must be in the same phase',
    'Cannot delete task:',
    'Current phase of original task not found',
    'Current phase not found',
    'Current status mapping not found',
    'Dependency not found',
    'Failed to create status mappings for target project',
    'Failed to find or create status mappings for target project',
    'One or both tasks not found',
    'No valid status mapping found',
    'No valid status mappings found',
    'Original task not found',
    'Phase not found',
    'Project not found',
    'Project phase not found',
    'Some tasks not found',
    'Target project has no status mappings after default mapping bootstrap',
    'Target phase not found',
    'Target status not found',
    'Target status not associated',
    'Task not found',
    'Task reorder neighbor must belong to the same phase and status',
    'Team lead not found',
    'Team not found',
];

function projectTaskActionErrorFrom(error: unknown): ProjectTaskActionError | null {
    if (isActionMessageError(error) || isActionPermissionError(error)) {
        return error as ProjectTaskActionError;
    }

    if (error instanceof Error) {
        if (error.message === 'Permission denied: Cannot read project' || error.message.startsWith('Project not found')) {
            return actionError('Task not found');
        }
        if (error.message.includes('Permission denied')) {
            const descriptionPermission = /description|Description|Cannot edit this (project|task)|Cannot read the saved task/.test(error.message);
            return permissionError(error.message, descriptionPermission ? 'projects:errors.permissions.descriptionImages' : undefined);
        }
        if (EXPECTED_PROJECT_TASK_ERROR_PREFIXES.some((message) => error.message.startsWith(message))) {
            return actionError(error.message);
        }
    }

    const firstIssue = (error as { issues?: unknown[] })?.issues?.[0];
    if (firstIssue && typeof firstIssue === 'object') {
        return actionErrorFromValidationIssue(firstIssue);
    }

    const dbError = error as { code?: string; column?: string };
    if (dbError?.code === '22P02') {
        return actionError('One of the selected task values is invalid. Please refresh and try again.', 'projects:errors.task.invalidValue');
    }
    if (dbError?.code === '23502') {
        return dbError.column
          ? actionError(
              `Missing required task field: ${dbError.column}.`,
              'projects:errors.task.missingFieldNamed',
              { field: dbError.column },
            )
          : actionError('Missing required task field.', 'projects:errors.task.missingField');
    }
    if (dbError?.code === '23503') {
        return actionError('One of the selected project or task records no longer exists. Please refresh and try again.', 'projects:errors.task.referenceMissing');
    }
    if (dbError?.code === '23505') {
        return actionError('This task change conflicts with an existing record. Please refresh and try again.', 'projects:errors.task.conflict');
    }
    if (dbError?.code === '23514') {
        return actionError('One of the task values is not allowed. Please review the form and try again.', 'projects:errors.task.notAllowed');
    }

    return null;
}

/**
 * Async wrapper around the classifier above for a caller outside this
 * 'use server' module -- every export here must be async, but the
 * classification itself needs no I/O. TicketService's inline ticket-create
 * link uses it so a create-time refusal from `addTicketLinkInTransaction`
 * maps to the same 4xx this module's own actions, and the REST link
 * endpoint, already give the identical refusal.
 */
export async function toProjectTaskActionError(error: unknown): Promise<ProjectTaskActionError | null> {
    return projectTaskActionErrorFrom(error);
}

async function withProjectTaskActionErrors<T>(work: () => Promise<T>): Promise<T | ProjectTaskActionError> {
    try {
        return await work();
    } catch (error) {
        const expected = projectTaskActionErrorFrom(error);
        if (expected) {
            return expected;
        }
        throw error;
    }
}

/** Capture event payloads during the write, publish only after its outer commit. */
function projectEventsAfterCommit(trx: Knex.Transaction) {
    return {
        publishEvent: async <E extends Parameters<typeof publishEventNow>[0]>(
            event: E,
            options?: Parameters<typeof publishEventNow>[1],
        ): Promise<void> => {
            registerAfterCommit(trx, () => publishEventNow(event, options), event.eventType);
        },
        // Generic over the event type so the builder-minted payload contract holds.
        publishWorkflowEvent: async <T extends WorkflowCatalogEventType>(
            params: Parameters<typeof publishWorkflowEventNow<T>>[0],
            options?: Parameters<typeof publishWorkflowEventNow<T>>[1],
        ): Promise<void> => {
            registerAfterCommit(trx, () => publishWorkflowEventNow<T>(params, options), params.eventType);
        },
    };
}

function tenantScopedTable(
    conn: Knex | Knex.Transaction,
    table: string,
    tenant: string,
): Knex.QueryBuilder {
    return tenantDb(conn, tenant).table(table);
}

// Local (not exported) because every export of a 'use server' module must be an
// async function; the type is erased, but keeping it private avoids the trap.
interface EffectiveTaskService {
    serviceId: string | null;
    serviceName: string | null;
    /** Carried so callers can apply isTimeEntryService without the catalog. */
    billingMethod: string | null;
    source: ProjectServiceSource | null;
    /** The phase → project fallback alone, ignoring the task's own service. */
    inherited: {
        serviceId: string | null;
        serviceName: string | null;
        billingMethod: string | null;
        source: 'phase' | 'project' | null;
    };
}

function projectTaskDependencyTaskQuery(
    trx: Knex.Transaction,
    tenant: string
): Knex.QueryBuilder {
    return tenantScopedTable(trx, 'project_task_dependencies as ptd', tenant);
}



// Helper functions for workflow events
async function resolveProjectStatusInfo(
  trx: Knex.Transaction,
  tenant: string,
  projectStatusMappingId: string
): Promise<{ status: string; isClosed: boolean }> {
  const query = tenantScopedTable(trx, 'project_status_mappings as psm', tenant);
  tenantDb(trx, tenant).tenantJoin(query, 'statuses as s', 'psm.status_id', 's.status_id', { type: 'left' });
  tenantDb(trx, tenant).tenantJoin(query, 'standard_statuses as ss', 'psm.standard_status_id', 'ss.standard_status_id', { type: 'left' });
  const row = await query
    .where({ 'psm.project_status_mapping_id': projectStatusMappingId })
    .select(
      trx.raw(
        'COALESCE(psm.custom_name, s.name, ss.name, psm.project_status_mapping_id::text) as status_name'
      ),
      trx.raw('COALESCE(s.is_closed, ss.is_closed, false) as is_closed')
    )
    .first<{ status_name: string; is_closed: boolean }>();

  if (!row) {
    return { status: projectStatusMappingId, isClosed: false };
  }

  return { status: row.status_name, isClosed: Boolean(row.is_closed) };
}


// LEVERAGE: pattern project-effective-status-scope — shared task choices must preserve this phase-over-project fallback rule.
async function getEffectiveProjectStatusMappings(
  trx: Knex.Transaction,
  tenant: string,
  projectId: string,
  phaseId?: string | null
): Promise<ProjectStatusMappingDetails[]> {
  if (!phaseId) {
    return getScopedProjectStatusMappings(trx, tenant, projectId);
  }

  const phaseMappings = await getScopedProjectStatusMappings(trx, tenant, projectId, phaseId);
  if (phaseMappings.length > 0) {
    return phaseMappings;
  }

  return getScopedProjectStatusMappings(trx, tenant, projectId);
}

async function getProjectStatusMappingDetails(
  trx: Knex.Transaction,
  tenant: string,
  projectStatusMappingId: string
): Promise<ProjectStatusMappingDetails | null> {
  const query = tenantScopedTable(trx, 'project_status_mappings as psm', tenant);
  tenantDb(trx, tenant).tenantJoin(query, 'statuses as s', 'psm.status_id', 's.status_id', { type: 'left' });
  tenantDb(trx, tenant).tenantJoin(query, 'standard_statuses as ss', 'psm.standard_status_id', 'ss.standard_status_id', { type: 'left' });
  const row = await query
    .where({ 'psm.project_status_mapping_id': projectStatusMappingId })
    .select(
      'psm.*',
      trx.raw('COALESCE(psm.custom_name, s.name, ss.name, psm.project_status_mapping_id::text) as status_name'),
      trx.raw('COALESCE(psm.custom_name, s.name, ss.name, psm.project_status_mapping_id::text) as name'),
      trx.raw('COALESCE(s.is_closed, ss.is_closed, false) as is_closed')
    )
    .first<ProjectStatusMappingDetails>();

  return row ?? null;
}

function resolveSameProjectTargetStatusMapping(
  sourceMapping: ProjectStatusMappingDetails,
  targetMappings: ProjectStatusMappingDetails[]
): ProjectStatusMappingDetails | null {
  const existingTargetMapping = targetMappings.find((mapping) =>
    mapping.project_status_mapping_id === sourceMapping.project_status_mapping_id
  );

  if (existingTargetMapping) {
    return existingTargetMapping;
  }

  const sameNameMapping = targetMappings.find((mapping) =>
    mapping.status_name === sourceMapping.status_name
  );

  if (sameNameMapping) {
    return sameNameMapping;
  }

  if (!sourceMapping.is_closed) {
    const firstOpenMapping = targetMappings.find((mapping) => !mapping.is_closed);
    if (firstOpenMapping) {
      return firstOpenMapping;
    }
  } else {
    const firstClosedMapping = targetMappings.find((mapping) => mapping.is_closed);
    if (firstClosedMapping) {
      return firstClosedMapping;
    }
  }

  return targetMappings[0] ?? null;
}

function resolveTaskBlockRelation(params: {
  dependencyType: DependencyType;
  predecessorTaskId: string;
  successorTaskId: string;
}): { blockedTaskId: string; blockedByTaskId: string } | null {
  if (params.dependencyType === 'blocks') {
    return { blockedTaskId: params.successorTaskId, blockedByTaskId: params.predecessorTaskId };
  }
  if (params.dependencyType === 'blocked_by') {
    return { blockedTaskId: params.predecessorTaskId, blockedByTaskId: params.successorTaskId };
  }
  return null;
}


async function checkPermission(user: IUser, resource: string, action: string, knexConnection?: Knex | Knex.Transaction): Promise<void> {
    const hasPermissionResult = await hasPermission(user, resource, action, knexConnection);
    if (!hasPermissionResult) {
        throw new Error(`Permission denied: Cannot ${action} ${resource}`);
    }
}

async function isProjectReadAdmin(
    user: IUserWithRoles,
    trx: Knex.Transaction
): Promise<boolean> {
    return hasPermission(user, 'project', 'read', trx);
}

/**
 * Builds the per-ticket assignee set: primary assignee + ticket_resources
 * additional agents + members of the ticket's assigned_team_id. Used to gate
 * non-admin (no project:read) access to linked tickets.
 */
export async function buildTicketAssigneeSetByTicketId(
    trx: Knex.Transaction,
    tenant: string,
    ticketIds: string[]
): Promise<Map<string, Set<string>>> {
    const result = new Map<string, Set<string>>();
    const uniqueIds = Array.from(new Set(ticketIds.filter(Boolean)));
    if (uniqueIds.length === 0) {
        return result;
    }

    const tickets = await tenantScopedTable(trx, 'tickets', tenant)
        .whereIn('ticket_id', uniqueIds)
        .select<{ ticket_id: string; assigned_to: string | null; assigned_team_id: string | null }[]>(
            'ticket_id',
            'assigned_to',
            'assigned_team_id'
        );

    for (const ticket of tickets) {
        const set = new Set<string>();
        if (ticket.assigned_to) set.add(ticket.assigned_to);
        result.set(ticket.ticket_id, set);
    }

    const additional = await tenantScopedTable(trx, 'ticket_resources', tenant)
        .whereIn('ticket_id', uniqueIds)
        .whereNotNull('additional_user_id')
        .select<{ ticket_id: string; additional_user_id: string }[]>('ticket_id', 'additional_user_id');
    for (const row of additional) {
        result.get(row.ticket_id)?.add(row.additional_user_id);
    }

    const teamIds = Array.from(new Set(tickets.map((t) => t.assigned_team_id).filter((id): id is string => Boolean(id))));
    if (teamIds.length > 0) {
        const members = await tenantScopedTable(trx, 'team_members', tenant)
            .whereIn('team_id', teamIds)
            .select<{ team_id: string; user_id: string }[]>('team_id', 'user_id');
        const membersByTeam = new Map<string, string[]>();
        for (const row of members) {
            const ids = membersByTeam.get(row.team_id) ?? [];
            ids.push(row.user_id);
            membersByTeam.set(row.team_id, ids);
        }
        for (const ticket of tickets) {
            if (!ticket.assigned_team_id) continue;
            const teamMembers = membersByTeam.get(ticket.assigned_team_id) ?? [];
            const set = result.get(ticket.ticket_id);
            if (!set) continue;
            for (const id of teamMembers) set.add(id);
        }
    }

    return result;
}

/**
 * Builds the per-task assignee set: primary assignee + task_resources
 * additional agents + members of the task's assigned_team_id.
 */
export async function buildTaskAssigneeSetByTaskId(
    trx: Knex.Transaction,
    tenant: string,
    taskIds: string[]
): Promise<Map<string, Set<string>>> {
    const result = new Map<string, Set<string>>();
    const uniqueIds = Array.from(new Set(taskIds.filter(Boolean)));
    if (uniqueIds.length === 0) {
        return result;
    }

    const tasks = await tenantScopedTable(trx, 'project_tasks', tenant)
        .whereIn('task_id', uniqueIds)
        .select<{ task_id: string; assigned_to: string | null; assigned_team_id: string | null }[]>(
            'task_id',
            'assigned_to',
            'assigned_team_id'
        );

    for (const task of tasks) {
        const set = new Set<string>();
        if (task.assigned_to) set.add(task.assigned_to);
        result.set(task.task_id, set);
    }

    const additional = await tenantScopedTable(trx, 'task_resources', tenant)
        .whereIn('task_id', uniqueIds)
        .whereNotNull('additional_user_id')
        .select<{ task_id: string; additional_user_id: string }[]>('task_id', 'additional_user_id');
    for (const row of additional) {
        result.get(row.task_id)?.add(row.additional_user_id);
    }

    const teamIds = Array.from(new Set(tasks.map((t) => t.assigned_team_id).filter((id): id is string => Boolean(id))));
    if (teamIds.length > 0) {
        const members = await tenantScopedTable(trx, 'team_members', tenant)
            .whereIn('team_id', teamIds)
            .select<{ team_id: string; user_id: string }[]>('team_id', 'user_id');
        const membersByTeam = new Map<string, string[]>();
        for (const row of members) {
            const ids = membersByTeam.get(row.team_id) ?? [];
            ids.push(row.user_id);
            membersByTeam.set(row.team_id, ids);
        }
        for (const task of tasks) {
            if (!task.assigned_team_id) continue;
            const teamMembers = membersByTeam.get(task.assigned_team_id) ?? [];
            const set = result.get(task.task_id);
            if (!set) continue;
            for (const id of teamMembers) set.add(id);
        }
    }

    return result;
}

export async function filterAuthorizedTicketIds(
    trx: Knex.Transaction,
    tenant: string,
    user: IUserWithRoles,
    ticketIds: string[]
): Promise<Set<string>> {
    const uniqueTicketIds = Array.from(new Set(ticketIds.filter(Boolean)));
    if (uniqueTicketIds.length === 0) {
        return new Set();
    }

    if (await isProjectReadAdmin(user, trx)) {
        return new Set(uniqueTicketIds);
    }

    const assigneesByTicket = await buildTicketAssigneeSetByTicketId(trx, tenant, uniqueTicketIds);
    const allowed = new Set<string>();
    for (const ticketId of uniqueTicketIds) {
        if (assigneesByTicket.get(ticketId)?.has(user.user_id)) {
            allowed.add(ticketId);
        }
    }
    return allowed;
}

async function assertTicketReadAllowedById(
    trx: Knex.Transaction,
    tenant: string,
    user: IUserWithRoles,
    ticketId: string
): Promise<void> {
    const allowedTicketIds = await filterAuthorizedTicketIds(trx, tenant, user, [ticketId]);
    if (!allowedTicketIds.has(ticketId)) {
        throw new Error('Permission denied: Cannot read ticket');
    }
}

/** What a project read decision leaves a reader of the project's phases and tasks with. */
type ProjectReadAccess = { redactedFields: string[]; governed: boolean };

/**
 * Throws unless the caller may read the project; returns the fields that decision redacts for the project and so for
 * its phases and tasks (empty for everyone the kernel hides nothing from), and whether a built-in resolver governs the
 * caller. Read paths that return phase or task rows load them masked through `loadAuthorizedProjectTasks` /
 * `loadAuthorizedProjectPhase(s)` with these fields.
 */
async function assertProjectReadAllowedById(
    trx: Knex.Transaction,
    tenant: string,
    user: IUserWithRoles,
    projectId: string
): Promise<ProjectReadAccess> {
    const [decision] = await authorizeProjectsByIds(trx, tenant, user, [projectId]);
    if (!decision?.allowed || projectIdentityHidden(decision.redactedFields)) {
        throw new Error('Permission denied: Cannot read project');
    }
    return { redactedFields: decision.redactedFields, governed: decision.governed };
}

/** Resolve clean read and effective update decisions for every parent touched by a task write. */
async function assertTaskMutationAllowed(
    trx: Knex.Transaction,
    tenant: string,
    user: IUserWithRoles,
    projectIds: readonly string[],
    taskFields: readonly string[],
    checklistFields: readonly string[],
): Promise<void> {
    await assertProjectMutationAllowed(trx, tenant, user, projectIds, [
        { resource: 'project_tasks', fields: taskFields },
        { resource: 'task_checklist_items', fields: checklistFields },
    ]);
}

type ProjectMutationResource = 'project_tasks' | 'task_checklist_items' | 'project_ticket_links' | 'task_resources' | 'project_status_mappings' | 'project_task_dependencies';

type ProjectMutationWrite = { resource: ProjectMutationResource; fields: readonly string[] };

/** Throws unless the caller may read the project; returns the loaded project. */
async function assertProjectReadAllowed(
    trx: Knex.Transaction,
    tenant: string,
    user: IUserWithRoles,
    projectId: string
): Promise<IProject> {
    const project = await ProjectModel.getById(trx, tenant, projectId);
    if (!project) {
        throw new Error('Project not found');
    }
    const authorizeProjectRead = await createProjectReadAuthorizer(trx, tenant, user);
    const decision = await authorizeProjectRead(project);
    if (!decision.allowed) {
        throw new Error('Permission denied: Cannot read project');
    }
    return project;
}

/** Resolve and enforce effective update access for every project owning persisted child writes. */
async function assertProjectMutationAllowed(
    trx: Knex.Transaction,
    tenant: string,
    user: IUserWithRoles,
    projectRef: string | readonly string[],
    actionOrWrites: 'read' | 'update' | 'delete' | readonly ProjectMutationWrite[] = 'update',
): Promise<void> {
    const projectIds = Array.isArray(projectRef) ? projectRef : [projectRef as string];
    const uniqueProjectIds = [...new Set(projectIds)];
    const action = typeof actionOrWrites === 'string' ? actionOrWrites : 'update';
    const writes: readonly ProjectMutationWrite[] = Array.isArray(actionOrWrites) ? actionOrWrites : [];
    const authorizeRead = await createProjectReadAuthorizer(trx, tenant, user, 'read');
    const authorizeAction = action === 'update' || action === 'delete'
        ? await createProjectReadAuthorizer(trx, tenant, user, action)
        : authorizeRead;
    for (const projectId of uniqueProjectIds) {
        const project = await ProjectModel.getById(trx, tenant, projectId);
        if (!project) throw new Error('Project not found');
        const readDecision = await authorizeRead(project);
        if (!readDecision.allowed) {
            throw new Error('Permission denied: Cannot read project');
        }
        if (action !== 'read') {
            const decision = await authorizeAction(project);
            const redactedFields = [
                ...(readDecision.redactedFields ?? []),
                ...(decision.redactedFields ?? []),
            ];
            if (!decision.allowed || isWholeProjectRedacted(redactedFields)) {
                throw new Error(`Permission denied: Cannot ${action} project`);
            }
            for (const write of writes) {
                assertProjectChildFieldsWritable(redactedFields, write.resource, write.fields);
            }
        }
    }
}

async function getTenantTask(
    trx: Knex.Transaction,
    tenant: string,
    taskId: string,
): Promise<Pick<IProjectTask, 'task_id' | 'phase_id'> | null> {
    const task = await tenantScopedTable(trx, 'project_tasks', tenant)
        .where({ task_id: taskId })
        .first() as Pick<IProjectTask, 'task_id' | 'phase_id'> | undefined;
    return task ?? null;
}

function checklistMutationFields(
    existingItems: readonly Partial<ITaskChecklistItem>[],
    insertedItems: readonly Partial<ITaskChecklistItem>[],
): string[] {
    const fields = [
        ...existingItems.flatMap((item) => Object.keys(item)),
        ...insertedItems.flatMap((item) => Object.keys(item)),
    ];
    if (insertedItems.length > 0) fields.push('checklist_item_id', 'task_id', 'tenant', 'created_at', 'updated_at');
    return fields;
}

async function resolveProjectIdForPhase(
    trx: Knex.Transaction,
    tenant: string,
    phaseId: string
): Promise<string | null> {
    const row = await tenantScopedTable(trx, 'project_phases', tenant)
        .where({ phase_id: phaseId })
        .first<{ project_id: string }>('project_id');

    return row?.project_id ?? null;
}

async function resolveProjectIdForTask(
    trx: Knex.Transaction,
    tenant: string,
    taskId: string
): Promise<string | null> {
    const query = tenantScopedTable(trx, 'project_tasks as pt', tenant);
    tenantDb(trx, tenant).tenantJoin(query, 'project_phases as pp', 'pt.phase_id', 'pp.phase_id');
    const row = await query
        .where({ 'pt.task_id': taskId })
        .first<{ project_id: string }>('pp.project_id');

    return row?.project_id ?? null;
}

async function projectAuthorizedTaskDependencies(
    trx: Knex.Transaction,
    tenant: string,
    user: IUserWithRoles,
    dependencies: IProjectTaskDependency[],
): Promise<IProjectTaskDependency[]> {
    if (dependencies.length === 0) return [];
    const endpointIds = Array.from(new Set(dependencies.flatMap((dependency) => [
        dependency.predecessor_task_id, dependency.successor_task_id,
    ])));
    const db = tenantDb(trx, tenant);
    const query = db.table('project_tasks as pt');
    db.tenantJoin(query, 'project_phases as pp', 'pt.phase_id', 'pp.phase_id');
    const identities = await query.whereIn('pt.task_id', endpointIds)
        .select<Array<{ task_id: string; project_id: string | null }>>('pt.task_id', 'pp.project_id');
    const taskIdsByProject = new Map<string, string[]>();
    for (const { task_id, project_id } of identities) {
        if (!project_id) continue;
        const taskIds = taskIdsByProject.get(project_id) ?? [];
        taskIds.push(task_id);
        taskIdsByProject.set(project_id, taskIds);
    }

    // One non-throwing batch decision: a denied or unreadable endpoint project contributes no edge, but
    // must never abort the permitted project's response.
    const decisions = await authorizeProjectsByIds(
        trx, tenant, user, [...taskIdsByProject.keys()],
    );
    const redactionsByProject = new Map<string, string[]>();
    for (const { project, allowed, redactedFields } of decisions) {
        if (allowed && project.project_id && !projectIdentityHidden(redactedFields)
            && !projectTaskRelatedReadMask(redactedFields).dependenciesHidden) {
            redactionsByProject.set(project.project_id, redactedFields);
        }
    }

    const taskProjectionById = new Map<string, IProjectTask>();
    for (const [projectId, redactedFields] of redactionsByProject) {
        const taskIds = taskIdsByProject.get(projectId) ?? [];
        const tasks = await loadAuthorizedProjectTasks(trx, tenant, projectId, redactedFields, taskIds);
        for (const task of tasks) taskProjectionById.set(task.task_id, task);
    }

    return dependencies.flatMap((dependency) => {
        const predecessor = taskProjectionById.get(dependency.predecessor_task_id);
        const successor = taskProjectionById.get(dependency.successor_task_id);
        // A hidden task row must not remain observable through a dependency edge.
        if (!predecessor || !successor) return [];
        // Do not spread the dependency query row: board/list readers may have joined raw
        // endpoint aliases onto it, bypassing the masked task projections below.
        return [{
            tenant: dependency.tenant,
            dependency_id: dependency.dependency_id,
            predecessor_task_id: dependency.predecessor_task_id,
            successor_task_id: dependency.successor_task_id,
            dependency_type: dependency.dependency_type,
            lead_lag_days: dependency.lead_lag_days,
            notes: dependency.notes,
            created_at: dependency.created_at,
            updated_at: dependency.updated_at,
            predecessor_task_name: predecessor.task_name,
            predecessor_wbs_code: predecessor.wbs_code,
            predecessor_task_wbs_code: predecessor.wbs_code,
            predecessor_task_type_key: predecessor.task_type_key,
            successor_task_name: successor.task_name,
            successor_wbs_code: successor.wbs_code,
            successor_task_wbs_code: successor.wbs_code,
            successor_task_type_key: successor.task_type_key,
            predecessor_task: {
                task_id: predecessor.task_id,
                task_name: predecessor.task_name,
                wbs_code: predecessor.wbs_code,
                task_type_key: predecessor.task_type_key,
            },
            successor_task: {
                task_id: successor.task_id,
                task_name: successor.task_name,
                wbs_code: successor.wbs_code,
                task_type_key: successor.task_type_key,
            },
        }];
    });
}

async function projectAuthorizedTaskDependencyMap(
    trx: Knex.Transaction,
    tenant: string,
    user: IUserWithRoles,
    dependencyMap: Record<string, { predecessors: IProjectTaskDependency[]; successors: IProjectTaskDependency[] }>,
) {
    const all = Object.values(dependencyMap).flatMap(({ predecessors, successors }) => [...predecessors, ...successors]);
    const projected = await projectAuthorizedTaskDependencies(trx, tenant, user, all);
    const byId = new Map(projected.map((dependency) => [dependency.dependency_id, dependency]));
    return Object.fromEntries(Object.entries(dependencyMap).flatMap(([taskId, dependencies]) => {
        const predecessors = dependencies.predecessors.flatMap((edge) => byId.get(edge.dependency_id) ?? []);
        const successors = dependencies.successors.flatMap((edge) => byId.get(edge.dependency_id) ?? []);
        return predecessors.length || successors.length ? [[taskId, { predecessors, successors }]] : [];
    }));
}

async function resolveProjectIdForChecklistItem(
    trx: Knex.Transaction,
    tenant: string,
    checklistItemId: string
): Promise<string | null> {
    const query = tenantScopedTable(trx, 'task_checklist_items as tci', tenant);
    const db = tenantDb(trx, tenant);
    db.tenantJoin(query, 'project_tasks as pt', 'tci.task_id', 'pt.task_id');
    db.tenantJoin(query, 'project_phases as pp', 'pt.phase_id', 'pp.phase_id');
    const row = await query
        .where({ 'tci.checklist_item_id': checklistItemId })
        .first<{ project_id: string }>('pp.project_id');

    return row?.project_id ?? null;
}

async function resolveProjectIdForTaskResourceAssignment(
    trx: Knex.Transaction,
    tenant: string,
    assignmentId: string
): Promise<string | null> {
    const query = tenantScopedTable(trx, 'task_resources as tr', tenant);
    const db = tenantDb(trx, tenant);
    db.tenantJoin(query, 'project_tasks as pt', 'tr.task_id', 'pt.task_id');
    db.tenantJoin(query, 'project_phases as pp', 'pt.phase_id', 'pp.phase_id');
    const row = await query
        .where({ 'tr.assignment_id': assignmentId })
        .first<{ project_id: string }>('pp.project_id');

    return row?.project_id ?? null;
}

async function resolveProjectIdForTaskTicketLink(
    trx: Knex.Transaction,
    tenant: string,
    linkId: string
): Promise<string | null> {
    const row = await tenantScopedTable(trx, 'project_ticket_links', tenant)
        .where({ link_id: linkId })
        .first<{ project_id: string }>('project_id');

    return row?.project_id ?? null;
}

async function resolveProjectIdsForTicket(
    trx: Knex.Transaction,
    tenant: string,
    ticketId: string
): Promise<string[]> {
    const rows = await tenantScopedTable(trx, 'project_ticket_links', tenant)
        .where({ ticket_id: ticketId })
        .select<{ project_id: string }[]>('project_id');

    return Array.from(new Set(rows.map((row) => row.project_id)));
}

export const updateTaskWithChecklist = withAuth(async (
    user,
    { tenant },
    taskId: string,
    taskData: Partial<IProjectTask>,
    descriptionUpload?: TaskDescriptionUploadScope
): Promise<IProjectTask | null | ProjectTaskActionError> => {
    try {
        const {knex: db} = await createTenantKnex();

        return await withTransaction(db, async (trx: Knex.Transaction) => {
            const { publishWorkflowEvent, publishEvent } = projectEventsAfterCommit(trx);
            await assertTaskWritePermission(trx, tenant, user);
            const descriptionSession = descriptionUpload ? await lockTaskDescriptionSession(trx, tenant, user, descriptionUpload) : null;
            if (descriptionSession && (descriptionSession.committed_task_id ?? descriptionSession.task_id) !== taskId) throw new Error('Description session task mismatch');
            if (descriptionSession?.state === 'discarded' && !descriptionSession.committed_task_id) throw new Error('Description session was discarded');

            const existingTask = await ProjectTaskModel.getTaskById(trx, tenant, taskId);
            if (!existingTask) {
                throw new Error("Task not found");
            }
            const projectId = await resolveProjectIdForPhase(trx, tenant, existingTask.phase_id);
            if (!projectId) {
                throw new Error('Project not found for task');
            }
            await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, projectId, 'update');
            const access = await assertProjectReadAllowedById(trx, tenant, user as IUserWithRoles, projectId);
            const redactions = access.redactedFields;
            if (coManagedProjectFamilyMask(redactions, 'project_task').dropRow) {
                throw new Error('Permission denied: Cannot read project');
            }
            const governedWrite = await assertTaskWriteAllowedOnProject(trx, tenant, user as IUserWithRoles, projectId, access);
            assertTaskFieldsWritable({ ...existingTask }, taskData, redactions, governedWrite);
            if (taskData.assigned_to) {
                await assertTaskAssigneesInActorProjection(trx, tenant, user, [taskData.assigned_to], access);
            }
            // Remove tenant field if present in taskData
            const { checklist_items, tenant: _, ...taskUpdateData } = taskData;
            const validatedTaskData = validateData(updateTaskSchema, taskUpdateData);
            const validatedChecklistItems = checklist_items === undefined
                ? undefined
                : validateArray(createChecklistItemSchema, checklist_items);
            if (validatedChecklistItems !== undefined) {
                // Reading the old collection to authorize replacement/deletion
                // still requires clean parent read access.
                await assertProjectReadAllowedById(trx, tenant, user as IUserWithRoles, projectId);
            }
            const existingChecklistItems = validatedChecklistItems === undefined
                ? []
                : await ProjectTaskModel.getChecklistItems(trx, tenant, taskId);
            const targetProjectId = validatedTaskData.phase_id
                ? await resolveProjectIdForPhase(trx, tenant, validatedTaskData.phase_id)
                : projectId;
            if (!targetProjectId) throw new Error('Project phase not found');
            const persistenceTaskData = { ...validatedTaskData, updated_at: new Date() };
            await assertTaskMutationAllowed(
                trx,
                tenant,
                user as IUserWithRoles,
                [projectId, targetProjectId],
                Object.keys(persistenceTaskData),
                checklistMutationFields(existingChecklistItems, validatedChecklistItems ?? []),
            );

            if (descriptionSession || taskData.description !== undefined || taskData.description_rich_text !== undefined) {
                await validateTaskDescriptionImageReferences(trx, tenant, user, { ...existingTask, ...validatedTaskData }, descriptionUpload?.sessionId, existingTask, () => resolveMeetingDocumentBrowserActor(user, tenant));
            }
            const updatedTask = await ProjectTaskModel.updateTask(trx, tenant, taskId, persistenceTaskData as Partial<IProjectTask>);
            if (descriptionSession) await commitTaskDescriptionImages(trx, tenant, user, descriptionSession, taskId, updatedTask, () => resolveMeetingDocumentBrowserActor(user, tenant));
            // Commit pending uploads first, then authorize and associate every copied image.
            if (descriptionSession || taskData.description !== undefined || taskData.description_rich_text !== undefined) {
                await associateCopiedTaskDescriptionImages(trx, tenant, user, taskId, updatedTask, 'task', existingTask, { identify: () => resolveMeetingDocumentBrowserActor(user!, tenant) });
            }
            const webhookChanges = buildProjectTaskWebhookChanges(
                existingTask,
                updatedTask,
                Object.keys(validatedTaskData)
            );

            const phase = await ProjectModel.getPhaseById(trx, tenant, updatedTask.phase_id);
            if (phase) {
                const occurredAt = updatedTask.updated_at instanceof Date ? updatedTask.updated_at : new Date();
                const ctx = {
                    tenantId: tenant,
                    occurredAt,
                    actor: { actorType: 'USER' as const, actorUserId: user.user_id },
                };

                if ('assigned_to' in taskData && existingTask.assigned_to !== updatedTask.assigned_to && updatedTask.assigned_to) {
                    await publishWorkflowEvent({
                        eventType: 'PROJECT_TASK_ASSIGNED',
                        ctx,
                        payload: buildProjectTaskAssignedPayload({
                            projectId: phase.project_id,
                            taskId,
                            assignedToId: updatedTask.assigned_to,
                            assignedToType: 'user',
                            assignedByUserId: user.user_id,
                            assignedByName: user.first_name && user.last_name ? `${user.first_name} ${user.last_name}` : undefined,
                            assignedAt: occurredAt,
                        }),
                    });
                }

                if (
                    'project_status_mapping_id' in taskData &&
                    existingTask.project_status_mapping_id !== updatedTask.project_status_mapping_id
                ) {
                    const [beforeStatus, afterStatus] = await Promise.all([
                        resolveProjectStatusInfo(trx, tenant, existingTask.project_status_mapping_id),
                        resolveProjectStatusInfo(trx, tenant, updatedTask.project_status_mapping_id),
                    ]);

                    await publishWorkflowEvent({
                        eventType: 'PROJECT_TASK_STATUS_CHANGED',
                        ctx,
                        payload: buildProjectTaskStatusChangedPayload({
                            projectId: phase.project_id,
                            taskId,
                            previousStatus: beforeStatus.status,
                            newStatus: afterStatus.status,
                            changedAt: occurredAt,
                        }),
                    });

                    if (!beforeStatus.isClosed && afterStatus.isClosed) {
                        await publishWorkflowEvent({
                            eventType: 'PROJECT_TASK_COMPLETED',
                            ctx,
                            payload: buildProjectTaskCompletedPayload({
                                projectId: phase.project_id,
                                taskId,
                                completedByUserId: user.user_id,
                                completedAt: occurredAt,
                            }),
                        });
                    }
                }

                // Single shared PROJECT_TASK_UPDATED emit. Search reindexes on
                // any change (treats `changes` opaquely); the webhook builder
                // needs the rich {previous,new} diff, so emit that and gate on
                // a real field change (PRD F003 — no no-op deliveries).
                if (Object.keys(webhookChanges).length > 0) {
                    await publishWorkflowEvent({
                        eventType: 'PROJECT_TASK_UPDATED',
                        ctx,
                        payload: buildProjectTaskUpdatedPayload({
                            projectId: phase.project_id,
                            phaseId: phase.phase_id,
                            taskId,
                            userId: user.user_id,
                            updatedAt: occurredAt,
                            changes: webhookChanges,
                        }),
                    });
                }
            }

            if (validatedChecklistItems) {
                await ProjectTaskModel.deleteChecklistItems(trx, tenant, taskId);

                for (const item of validatedChecklistItems) {
                    await ProjectTaskModel.addChecklistItem(trx, tenant, taskId, item as Omit<ITaskChecklistItem, 'checklist_item_id' | 'task_id' | 'created_at' | 'updated_at' | 'tenant'>);
                }
            }

            const [task] = await loadAuthorizedProjectTasks(trx, tenant, projectId, redactions, [taskId]);
            return task ?? null;
        });
    } catch (error) {
        const expected = projectTaskActionErrorFrom(error);
        if (expected) {
            return expected;
        }
        console.error('Error updating task:', error);
        throw error;
    }
});

export const addTaskToPhase = withAuth(async (
    user,
    { tenant },
    phaseId: string,
    taskData: Omit<IProjectTask, 'task_id' | 'phase_id' | 'created_at' | 'updated_at' | 'tenant' | 'actual_hours' | 'project_status_mapping_id'>
        & { project_status_mapping_id?: string },
    checklistItems: Omit<ITaskChecklistItem, 'checklist_item_id' | 'task_id' | 'created_at' | 'updated_at' | 'tenant'>[],
    descriptionUpload?: TaskDescriptionUploadScope
): Promise<IProjectTask | null | ProjectTaskActionError> => {
    try {
        const {knex: db} = await createTenantKnex();

        return await withTransaction(db, async (trx: Knex.Transaction) => {
            const { publishWorkflowEvent } = projectEventsAfterCommit(trx);
            await checkPermission(user, 'project', 'update', trx);
            const descriptionSession = descriptionUpload ? await lockTaskDescriptionSession(trx, tenant, user, descriptionUpload) : null;
            if (descriptionSession && (descriptionSession.task_id || descriptionSession.phase_id !== phaseId)) throw new Error('Description session phase mismatch');
            if (descriptionSession && !descriptionSession.committed_task_id && descriptionSession.state !== 'open') throw new Error('Description session was discarded');
            const projectId = await resolveProjectIdForPhase(trx, tenant, phaseId);
            if (!projectId) {
                throw new Error('Project phase not found');
            }
            const access = await assertProjectReadAllowedById(trx, tenant, user as IUserWithRoles, projectId);
            if (coManagedProjectFamilyMask(access.redactedFields, 'project_phase').dropRow) {
                throw new Error('Permission denied: Cannot create task in this phase');
            }
            const canRead = await hasPermission(user, 'project', 'read', trx);
            if (descriptionSession?.committed_task_id) {
                if (!canRead) return null;
                const [task] = await loadAuthorizedProjectTasks(trx, tenant, projectId, access.redactedFields, [descriptionSession.committed_task_id]);
                return task ?? null;
            }
            const statusHidden = !canRead || projectStatusesHidden(access.redactedFields);
            const statuses = await ProjectModel.getProjectTaskStatuses(trx, tenant, projectId, phaseId);
            const status = statusHidden || !taskData.project_status_mapping_id
                ? statuses.find((mapping) => mapping.is_visible && !mapping.is_closed)
                : statuses.find((mapping) => mapping.project_status_mapping_id === taskData.project_status_mapping_id);
            if (!status) return permissionError('Permission denied: No usable task status is available for this phase');

            const validatedTaskData = validateData(createTaskInputSchema, { ...taskData, project_status_mapping_id: status.project_status_mapping_id });
            const validatedChecklistItems = validateArray(createChecklistItemSchema, checklistItems);
            await validateTaskDescriptionImageReferences(trx, tenant, user, validatedTaskData as any, descriptionUpload?.sessionId, undefined, () => resolveMeetingDocumentBrowserActor(user, tenant));
            await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, projectId, 'update');
            const taskInsert = await ProjectTaskModel.prepareTaskInsert(
                trx,
                tenant,
                phaseId,
                validatedTaskData as Parameters<typeof ProjectTaskModel.prepareTaskInsert>[3],
            );
            // Apply canonical task read aliases to the generated WBS as well as the persisted-field guard below.
            assertTaskFieldsWritable({}, { wbs_code: taskInsert.wbs_code }, access.redactedFields);
            await assertTaskMutationAllowed(
                trx,
                tenant,
                user as IUserWithRoles,
                [projectId],
                Object.keys(taskInsert),
                checklistMutationFields([], validatedChecklistItems),
            );

            const newTask = await ProjectTaskModel.insertPreparedTask(trx, tenant, taskInsert);

            if (descriptionSession) await commitTaskDescriptionImages(trx, tenant, user, descriptionSession, newTask.task_id, newTask, () => resolveMeetingDocumentBrowserActor(user, tenant));
            await associateCopiedTaskDescriptionImages(trx, tenant, user, newTask.task_id, newTask, undefined, undefined, { identify: () => resolveMeetingDocumentBrowserActor(user!, tenant) });

            const phase = await ProjectModel.getPhaseById(trx, tenant, phaseId);
            if (phase) {
                const occurredAt = newTask.created_at instanceof Date ? newTask.created_at : new Date();
                const ctx = {
                    tenantId: tenant,
                    occurredAt,
                    actor: { actorType: 'USER' as const, actorUserId: user.user_id },
                };
                const statusInfo = await resolveProjectStatusInfo(trx, tenant, newTask.project_status_mapping_id);

                await publishWorkflowEvent({
                    eventType: 'PROJECT_TASK_CREATED',
                    ctx,
                    payload: buildProjectTaskCreatedPayload({
                        projectId: phase.project_id,
                        taskId: newTask.task_id,
                        title: newTask.task_name,
                        dueDate: newTask.due_date,
                        status: statusInfo.status,
                        createdByUserId: user.user_id,
                        createdAt: occurredAt,
                    }),
                });

                if (newTask.assigned_to) {
                    await publishWorkflowEvent({
                        eventType: 'PROJECT_TASK_ASSIGNED',
                        ctx,
                        payload: buildProjectTaskAssignedPayload({
                            projectId: phase.project_id,
                            taskId: newTask.task_id,
                            assignedToId: newTask.assigned_to,
                            assignedToType: 'user',
                            assignedByUserId: user.user_id,
                            assignedByName: user.first_name && user.last_name ? `${user.first_name} ${user.last_name}` : undefined,
                            assignedAt: occurredAt,
                        }),
                    });
                }
            }

            for (const item of validatedChecklistItems) {
                await ProjectTaskModel.addChecklistItem(trx, tenant, newTask.task_id, item as Omit<ITaskChecklistItem, 'checklist_item_id' | 'task_id' | 'created_at' | 'updated_at' | 'tenant'>);
            }

            if (!canRead) return null;
            const [task] = await loadAuthorizedProjectTasks(trx, tenant, projectId, access.redactedFields, [newTask.task_id]);
            return task ?? null;
        });
    } catch (error) {
        const expected = projectTaskActionErrorFrom(error);
        if (expected) {
            return expected;
        }
        console.error('Error adding task to phase:', error);
        throw error;
    }
});

export const updateTaskStatus = withAuth(async (
    user,
    { tenant },
    taskId: string,
    projectStatusMappingId: string,
    beforeTaskId?: string | null,
    afterTaskId?: string | null
): Promise<IProjectTask | ProjectTaskActionError> => {
    try {
        const {knex: db} = await createTenantKnex();

        return await withTransaction(db, async (trx: Knex.Transaction) => {
            const { publishWorkflowEvent } = projectEventsAfterCommit(trx);
            await assertTaskWritePermission(trx, tenant, user);

        try {
            // Get the current task to preserve its phase_id
            const task = await tenantScopedTable(trx, 'project_tasks', tenant)
                .where('task_id', taskId)
                .first() as IProjectTask | undefined;
            if (!task) {
                throw new Error('Task not found');
            }
            const sourceProjectId = await resolveProjectIdForPhase(trx, tenant, task.phase_id);
            if (!sourceProjectId) {
                throw new Error('Project not found for task');
            }
            await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, sourceProjectId, 'update');
            const access = await assertProjectReadAllowedById(trx, tenant, user as IUserWithRoles, sourceProjectId);
            const redactions = access.redactedFields;
            await assertTaskWriteAllowedOnProject(trx, tenant, user as IUserWithRoles, sourceProjectId, access);

            assertTaskFieldsWritable({}, { project_status_mapping_id: projectStatusMappingId }, redactions);

            // Validate the target status exists in the same project
            const targetStatus = await tenantScopedTable(trx, 'project_status_mappings', tenant)
                .where('project_status_mapping_id', projectStatusMappingId)
                .first();

            if (!targetStatus) {
                throw new Error('Target status not found');
            }
            if (targetStatus.project_id !== sourceProjectId) {
                throw new Error('Target status not associated with task project');
            }
            if (targetStatus.project_id) {
                await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, targetStatus.project_id, 'update');
                const targetAccess = await assertProjectReadAllowedById(trx, tenant, user as IUserWithRoles, targetStatus.project_id);
                await assertTaskWriteAllowedOnProject(trx, tenant, user as IUserWithRoles, targetStatus.project_id, targetAccess);
                assertTaskFieldsWritable({}, { project_status_mapping_id: projectStatusMappingId }, targetAccess.redactedFields);
            }
            await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, [sourceProjectId], [
                { resource: 'project_tasks', fields: ['project_status_mapping_id', 'order_key'] },
            ]);

            // Get order keys for positioning
            let beforeKey: string | null = null;
            let afterKey: string | null = null;

            if (beforeTaskId) {
                const beforeTask = await tenantScopedTable(trx, 'project_tasks', tenant)
                    .where({ task_id: beforeTaskId })
                    .first();
                if (!beforeTask || beforeTask.phase_id !== task.phase_id || beforeTask.project_status_mapping_id !== projectStatusMappingId) {
                    throw new Error('Task reorder neighbor must belong to the same phase and status');
                }
                beforeKey = beforeTask?.order_key || null;
                console.log('Before task:', beforeTaskId, 'key:', beforeKey);
            }

            if (afterTaskId) {
                const afterTask = await tenantScopedTable(trx, 'project_tasks', tenant)
                    .where({ task_id: afterTaskId })
                    .first();
                if (!afterTask || afterTask.phase_id !== task.phase_id || afterTask.project_status_mapping_id !== projectStatusMappingId) {
                    throw new Error('Task reorder neighbor must belong to the same phase and status');
                }
                afterKey = afterTask?.order_key || null;
                console.log('After task:', afterTaskId, 'key:', afterKey);
            }

            // If no position specified (checking for both null and undefined), add to end of target status
            if ((beforeKey === null || beforeKey === undefined) && (afterKey === null || afterKey === undefined)) {
                const lastTask = await tenantScopedTable(trx, 'project_tasks', tenant)
                    .where({
                        phase_id: task.phase_id,
                        project_status_mapping_id: projectStatusMappingId
                    })
                    .orderBy('order_key', 'desc')
                    .first();
                beforeKey = lastTask?.order_key || null;
                console.log('No position specified, adding to end. Last task key:', beforeKey);
            }

            const newOrderKey = OrderingService.generateKeyForPosition(beforeKey, afterKey);
            console.log('Generated new order key:', newOrderKey, 'between:', beforeKey, 'and', afterKey);

            // Update the task
            await tenantScopedTable(trx, 'project_tasks', tenant)
                .where('task_id', taskId)
                .update({
                    project_status_mapping_id: projectStatusMappingId,
                    order_key: newOrderKey,
                    updated_at: trx.fn.now()
                });

            const updatedTask = await tenantScopedTable(trx, 'project_tasks', tenant)
                .where('task_id', taskId)
                .first() as IProjectTask | undefined;
            if (!updatedTask) {
                throw new Error('Task not found after status update');
            }

            const phase = await ProjectModel.getPhaseById(trx, tenant, updatedTask.phase_id);
            if (phase) {
                const occurredAt = updatedTask.updated_at instanceof Date ? updatedTask.updated_at : new Date();
                const ctx = {
                    tenantId: tenant,
                    occurredAt,
                    actor: { actorType: 'USER' as const, actorUserId: user.user_id },
                };
                const [beforeStatus, afterStatus] = await Promise.all([
                    resolveProjectStatusInfo(trx, tenant, task.project_status_mapping_id),
                    resolveProjectStatusInfo(trx, tenant, updatedTask.project_status_mapping_id),
                ]);

                await publishWorkflowEvent({
                    eventType: 'PROJECT_TASK_STATUS_CHANGED',
                    ctx,
                    payload: buildProjectTaskStatusChangedPayload({
                        projectId: phase.project_id,
                        taskId,
                        previousStatus: beforeStatus.status,
                        newStatus: afterStatus.status,
                        changedAt: occurredAt,
                    }),
                });

                if (!beforeStatus.isClosed && afterStatus.isClosed) {
                    await publishWorkflowEvent({
                        eventType: 'PROJECT_TASK_COMPLETED',
                        ctx,
                        payload: buildProjectTaskCompletedPayload({
                            projectId: phase.project_id,
                            taskId,
                            completedByUserId: user.user_id,
                            completedAt: occurredAt,
                        }),
                    });
                }
            }

            return projectFamilyRow('task', updatedTask, redactions);
        } catch (error) {
            console.error('Error in updateTaskStatus transaction:', error);
            throw error;
        }
        });
    } catch (error) {
        const expected = projectTaskActionErrorFrom(error);
        if (expected) {
            return expected;
        }
        console.error('Error updating task status:', error);
        throw error;
    }
});

export const addChecklistItemToTask = withAuth(async (
    user,
    { tenant },
    taskId: string,
    itemData: Omit<ITaskChecklistItem, 'checklist_item_id' | 'task_id' | 'created_at' | 'updated_at'>
): Promise<ITaskChecklistItem | ProjectTaskActionError> => {
    try {
        const validatedData = validateData(createChecklistItemSchema, itemData);

        const {knex: db} = await createTenantKnex();
        return await withTransaction(db, async (trx: Knex.Transaction) => {
            await checkPermission(user, 'project', 'update', trx);
            const projectId = await resolveProjectIdForTask(trx, tenant, taskId);
            if (!projectId) {
                throw new Error('Project not found for task');
            }
            await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, [projectId], [
                { resource: 'task_checklist_items', fields: [...Object.keys(validatedData), 'task_id'] },
            ]);
            const access = await assertProjectReadAllowedById(trx, tenant, user as IUserWithRoles, projectId);
            assertTaskFieldsWritable({}, { checklist_items: [] }, access.redactedFields);
            return await ProjectTaskModel.addChecklistItem(trx, tenant, taskId, validatedData as Omit<ITaskChecklistItem, 'checklist_item_id' | 'task_id' | 'created_at' | 'updated_at' | 'tenant'>);
        });
    } catch (error) {
        const expected = projectTaskActionErrorFrom(error);
        if (expected) {
            return expected;
        }
        console.error('Error adding checklist item to task:', error);
        throw error;
    }
});

export const updateChecklistItem = withAuth(async (
    user,
    { tenant },
    checklistItemId: string,
    itemData: Partial<ITaskChecklistItem>
): Promise<ITaskChecklistItem | ProjectTaskActionError> => {
    try {
        const validatedData = validateData(updateChecklistItemSchema, itemData);

        const {knex: db} = await createTenantKnex();
        return await withTransaction(db, async (trx: Knex.Transaction) => {
            await checkPermission(user, 'project', 'update', trx);
            const existingItem = await tenantScopedTable(trx, 'task_checklist_items', tenant)
                .where({ checklist_item_id: checklistItemId })
                .first() as ITaskChecklistItem | undefined;
            const projectId = existingItem
                ? await resolveProjectIdForTask(trx, tenant, existingItem.task_id)
                : null;
            if (!projectId) {
                throw new Error('Project not found for checklist item');
            }
            const targetTaskId = typeof validatedData.task_id === 'string' ? validatedData.task_id : null;
            const targetProjectId = targetTaskId ? await resolveProjectIdForTask(trx, tenant, targetTaskId) : projectId;
            if (!targetProjectId) {
                throw new Error('Project not found for checklist item task');
            }
            await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, [projectId, targetProjectId], [
                { resource: 'task_checklist_items', fields: Object.keys(validatedData) },
            ]);
            const access = await assertProjectReadAllowedById(trx, tenant, user as IUserWithRoles, projectId);
            assertTaskFieldsWritable({}, { checklist_items: [] }, access.redactedFields);
            return await ProjectTaskModel.updateChecklistItem(trx, tenant, checklistItemId, validatedData);
        });
    } catch (error) {
        const expected = projectTaskActionErrorFrom(error);
        if (expected) {
            return expected;
        }
        console.error('Error updating checklist item:', error);
        throw error;
    }
});

export const deleteChecklistItem = withAuth(async (
    user,
    { tenant },
    checklistItemId: string
): Promise<void | ProjectTaskActionError> => {
    try {
        const {knex: db} = await createTenantKnex();
        await withTransaction(db, async (trx: Knex.Transaction) => {
            await checkPermission(user, 'project', 'delete', trx);
            const projectId = await resolveProjectIdForChecklistItem(trx, tenant, checklistItemId);
            if (!projectId) {
                throw new Error('Project not found for checklist item');
            }
            await assertProjectReadAllowedById(trx, tenant, user as IUserWithRoles, projectId);

            await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, [projectId], [
                { resource: 'task_checklist_items', fields: ['task_id', 'item_name', 'description', 'assigned_to', 'completed', 'due_date', 'order_number'] },
            ]);
            const access = await assertProjectReadAllowedById(trx, tenant, user as IUserWithRoles, projectId);
            assertTaskFieldsWritable({}, { checklist_items: [] }, access.redactedFields);
            await ProjectTaskModel.deleteChecklistItem(trx, tenant, checklistItemId);
        });
    } catch (error) {
        const expected = projectTaskActionErrorFrom(error);
        if (expected) {
            return expected;
        }
        console.error('Error deleting checklist item:', error);
        throw error;
    }
});

export const getTaskChecklistItems = withAuth(async (
    user,
    { tenant },
    taskId: string
): Promise<ITaskChecklistItem[] | ProjectTaskActionError> => {
    try {
        const {knex: db} = await createTenantKnex();
        return await withTransaction(db, async (trx: Knex.Transaction) => {
            await checkPermission(user, 'project', 'read', trx);
            const projectId = await resolveProjectIdForTask(trx, tenant, taskId);
            if (!projectId) {
                throw new Error('Project not found for task');
            }
            const readDecision = await assertProjectReadAllowedById(trx, tenant, user as IUserWithRoles, projectId);
            if (projectTaskRelatedReadMask(readDecision.redactedFields).checklistHidden) return [];
            return await ProjectTaskModel.getChecklistItems(trx, tenant, taskId);
        });
    } catch (error) {
        const expected = projectTaskActionErrorFrom(error);
        if (expected) {
            return expected;
        }
        console.error('Error fetching task checklist items:', error);
        throw error;
    }
});

export const deleteTask = withAuth(async (
    user,
    { tenant },
    taskId: string
): Promise<void | ProjectTaskActionError> => {
    try {
        const {knex: db} = await createTenantKnex();

        await withTransaction(db, async (trx: Knex.Transaction) => {
            const { publishEvent } = projectEventsAfterCommit(trx);
            await checkPermission(user, 'project', 'delete', trx);
            const projectId = await resolveProjectIdForTask(trx, tenant, taskId);
            if (!projectId) {
                throw new Error('Project not found for task');
            }
            await assertProjectReadAllowedById(trx, tenant, user as IUserWithRoles, projectId);
            await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, [projectId], [
                { resource: 'project_tasks', fields: ['task_id', 'tenant', 'phase_id', 'task_name', 'description', 'description_rich_text', 'start_date', 'due_date', 'estimated_hours', 'actual_hours', 'assigned_to', 'assigned_team_id', 'project_status_mapping_id', 'order_key', 'wbs_code', 'task_type_key', 'service_id', 'created_at', 'updated_at'] },
                { resource: 'task_checklist_items', fields: ['checklist_item_id', 'tenant', 'task_id', 'item_name', 'description', 'assigned_to', 'completed', 'due_date', 'order_number', 'created_at', 'updated_at'] },
                { resource: 'project_ticket_links', fields: ['link_id', 'tenant', 'project_id', 'phase_id', 'task_id', 'ticket_id', 'bill_under_project', 'created_at', 'updated_at'] },
                { resource: 'task_resources', fields: ['tenant', 'assignment_id', 'task_id', 'assigned_to', 'additional_user_id', 'role', 'created_at', 'updated_at'] },
                { resource: 'project_task_dependencies', fields: ['dependency_id', 'tenant', 'predecessor_task_id', 'successor_task_id', 'dependency_type', 'lead_lag_days', 'notes', 'created_at', 'updated_at'] },
            ]);

            // Check for associated time entries before proceeding
            const timeEntryCount = await tenantScopedTable(trx, 'time_entries', tenant)
                .where({
                    work_item_id: taskId,
                    work_item_type: 'project_task',
                })
                .count('* as count')
                .first();

            if (timeEntryCount && Number(timeEntryCount.count) > 0) {
                throw new Error(`Cannot delete task: ${timeEntryCount.count} associated time entries exist.`);
            }

            const ticketLinks = await ProjectTaskModel.getTaskTicketLinks(trx, tenant, taskId);

            for (const link of ticketLinks) {
                await ProjectTaskModel.deleteTaskTicketLink(trx, tenant, link.link_id);
            }

            await ProjectTaskModel.deleteChecklistItems(trx, tenant, taskId);

            // C6: return staging claims on the task (and detach installed lines / boxes) so nothing is left phantom-claimed.
            await releaseStagingForTask(trx, tenant, taskId, user.user_id);

            await ProjectTaskModel.deleteTask(trx, tenant, taskId);

            await publishEvent({
                eventType: 'PROJECT_TASK_DELETED',
                payload: {
                    tenantId: tenant,
                    projectId,
                    taskId,
                    userId: user.user_id,
                    timestamp: new Date().toISOString(),
                }
            });
        });
    } catch (error) {
        const expected = projectTaskActionErrorFrom(error);
        if (expected) {
            return expected;
        }
        console.error('Error deleting task:', error);
        throw error;
    }
});

/**
 * The whole link rule set — project:update, read on the ticket, and a mutation
 * decision on both the link's project and the task's own project — inside the
 * caller's transaction. Callers that already own a transaction (the REST ticket
 * create, which links the task it was given in the same transaction as the
 * insert) bind the link atomically with their own writes; `addTicketLinkAction`
 * is the UI's wrapper around it and keeps its behavior exactly.
 */
export async function addTicketLinkInTransaction(
    trx: Knex.Transaction,
    tenant: string,
    user: IUserWithRoles,
    {
        projectId,
        taskId,
        ticketId,
        phaseId,
        // Linking a ticket to a task means its time is project work unless the
        // linker says otherwise (alga-2026-0002622).
        billUnderProject = true,
    }: {
        projectId: string;
        taskId: string | null;
        ticketId: string;
        phaseId: string;
        billUnderProject?: boolean;
    }
): Promise<IProjectTicketLink> {
    await checkPermission(user, 'project', 'update', trx);
    await assertTicketReadAllowedById(trx, tenant, user, ticketId);
    const phaseProjectId = await resolveProjectIdForPhase(trx, tenant, phaseId);
    if (!phaseProjectId || phaseProjectId !== projectId) {
        throw new Error('Project phase not found for requested project');
    }
    await assertProjectMutationAllowed(trx, tenant, user, projectId, [
        { resource: 'project_ticket_links', fields: ['project_id', 'phase_id', 'task_id', 'ticket_id', 'bill_under_project'] },
    ]);
    if (taskId) {
        const task = await getTenantTask(trx, tenant, taskId);
        if (!task || task.phase_id !== phaseId) {
            throw new Error('Task not found in requested project phase');
        }
        const taskProjectId = await resolveProjectIdForTask(trx, tenant, taskId);
        if (!taskProjectId || taskProjectId !== projectId) {
            throw new Error('Project not found for task');
        }
        await assertProjectMutationAllowed(trx, tenant, user, taskProjectId, 'update');
    }
    return await ProjectTaskModel.addTaskTicketLink(trx, tenant, projectId, taskId, ticketId, phaseId, billUnderProject);
}

export const addTicketLinkAction = withAuth(async (
    user,
    { tenant },
    projectId: string,
    taskId: string | null,
    ticketId: string,
    phaseId: string,
    billUnderProject: boolean = true
): Promise<IProjectTicketLink | ProjectTaskActionError> => {
    try {
        const {knex: db} = await createTenantKnex();
        return await withTransaction(db, async (trx: Knex.Transaction) => addTicketLinkInTransaction(
            trx,
            tenant,
            user as IUserWithRoles,
            { projectId, taskId, ticketId, phaseId, billUnderProject },
        ));
    } catch (error) {
        const expected = projectTaskActionErrorFrom(error);
        if (expected) {
            return expected;
        }
        console.error('Error adding ticket link:', error);
        throw error;
    }
});

export const setTicketLinkBillingAction = withAuth(async (
    user,
    { tenant },
    linkId: string,
    billUnderProject: boolean
): Promise<void | ProjectTaskActionError> => {
    try {
        const {knex: db} = await createTenantKnex();
        await withTransaction(db, async (trx: Knex.Transaction) => {
            await checkPermission(user, 'project', 'update', trx);
            const link = await tenantScopedTable(trx, 'project_ticket_links', tenant)
                .where({ link_id: linkId })
                .first() as IProjectTicketLink | undefined;
            if (!link?.project_id) {
                throw new Error('Project not found for task ticket link');
            }
            const projectId = link.project_id;
            const affectedProjectIds = [projectId];
            if (link.phase_id) {
                const phaseProjectId = await resolveProjectIdForPhase(trx, tenant, link.phase_id);
                if (phaseProjectId !== projectId) throw new Error('Project phase not found for task ticket link');
                affectedProjectIds.push(phaseProjectId);
            }
            if (link.task_id) {
                const task = await getTenantTask(trx, tenant, link.task_id);
                const taskProjectId = task ? await resolveProjectIdForTask(trx, tenant, link.task_id) : null;
                if (!task || !taskProjectId || taskProjectId !== projectId || (link.phase_id && task.phase_id !== link.phase_id)) {
                    throw new Error('Task not found for task ticket link');
                }
                affectedProjectIds.push(taskProjectId);
            }
            await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, affectedProjectIds, [
                { resource: 'project_ticket_links', fields: ['bill_under_project'] },
            ]);
            await ProjectTaskModel.setTicketLinkBilling(trx, tenant, linkId, billUnderProject);
        });
    } catch (error) {
        const expected = projectTaskActionErrorFrom(error);
        if (expected) {
            return expected;
        }
        console.error('Error updating ticket link billing:', error);
        throw error;
    }
});

export const getTaskTicketLinksAction = withAuth(async (
    user,
    { tenant },
    taskId: string
): Promise<IProjectTicketLinkWithDetails[] | ProjectTaskActionError> => {
    try {
        const {knex: db} = await createTenantKnex();
        return await withTransaction(db, async (trx: Knex.Transaction) => {
            await checkPermission(user, 'project', 'read', trx);
            const projectId = await resolveProjectIdForTask(trx, tenant, taskId);
            if (!projectId) {
                throw new Error('Project not found for task');
            }
            const readDecision = await assertProjectReadAllowedById(trx, tenant, user as IUserWithRoles, projectId);
            if (projectTaskRelatedReadMask(readDecision.redactedFields).ticketLinksHidden) return [];
            const links = await ProjectTaskModel.getTaskTicketLinks(trx, tenant, taskId);
            const allowedTicketIds = await filterAuthorizedTicketIds(
                trx,
                tenant,
                user as IUserWithRoles,
                links.map((link) => link.ticket_id)
            );
            return links.map((link) => applyTicketLinkRestriction(link, allowedTicketIds));
        });
    } catch (error) {
        const expected = projectTaskActionErrorFrom(error);
        if (expected) {
            return expected;
        }
        console.error('Error getting task ticket links:', error);
        throw error;
    }
});

export const getLinkedTasksForTicketAction = withAuth(async (
    user,
    { tenant },
    ticketId: string
): Promise<ITicketLinkedTask[] | ProjectTaskActionError> => {
    try {
        const {knex: db} = await createTenantKnex();
        return await withTransaction(db, async (trx: Knex.Transaction) => {
            await checkPermission(user, 'project', 'read', trx);
            await assertTicketReadAllowedById(trx, tenant, user as IUserWithRoles, ticketId);
            const linkedTasks = await ProjectTaskModel.getLinkedTasksForTicket(trx, tenant, ticketId);
            if (linkedTasks.length === 0) {
                return linkedTasks;
            }

            const isAdmin = await isProjectReadAdmin(user as IUserWithRoles, trx);
            const assigneesByTask = isAdmin ? new Map<string, Set<string>>() : await buildTaskAssigneeSetByTaskId(
                trx,
                tenant,
                linkedTasks.map((task) => task.task_id)
            );
            const authorizeProjectRead = await createProjectReadAuthorizer(trx, tenant, user as IUserWithRoles);
            const decisionsByProject = new Map<string, Awaited<ReturnType<typeof authorizeProjectRead>>>();
            const projectByTask = new Map<string, string | null>();
            for (const task of linkedTasks) {
                const owningProjectId = await resolveProjectIdForTask(trx, tenant, task.task_id);
                projectByTask.set(task.task_id, owningProjectId);
                if (!owningProjectId || decisionsByProject.has(owningProjectId)) continue;
                const project = await ProjectModel.getById(trx, tenant, owningProjectId);
                decisionsByProject.set(owningProjectId, project ? await authorizeProjectRead(project) : { allowed: false, redactedFields: [], governed: false });
            }
            return linkedTasks.map((task) => {
                const owningProjectId = projectByTask.get(task.task_id);
                const ownershipMismatch = !owningProjectId || owningProjectId !== task.project_id;
                const decision = owningProjectId ? decisionsByProject.get(owningProjectId) : undefined;
                const denied = !decision?.allowed || isWholeProjectRedacted(decision.redactedFields ?? []);
                const isAssigned = isAdmin || (assigneesByTask.get(task.task_id)?.has(user.user_id) ?? false);
                const redactedFields = decision?.redactedFields ?? [];
                const hiddenTaskName = isProjectChildFieldRedacted(redactedFields, 'project_tasks', 'task_name');
                const hiddenProjectName = isProjectFieldRedacted(redactedFields, 'project_name');
                const hiddenPhaseName = isProjectChildFieldRedacted(redactedFields, 'project_phases', 'phase_name');
                const hiddenStatus = isProjectChildFieldRedacted(redactedFields, 'project_status_mappings', 'custom_name')
                    || isProjectChildFieldRedacted(redactedFields, 'statuses', 'name')
                    || isProjectChildFieldRedacted(redactedFields, 'standard_statuses', 'name');
                const hiddenIsClosed = isProjectChildFieldRedacted(redactedFields, 'statuses', 'is_closed')
                    || isProjectChildFieldRedacted(redactedFields, 'standard_statuses', 'is_closed');
                if (denied || ownershipMismatch || !isAssigned) {
                    return { ...task, task_name: '', project_name: null, phase_name: null, status_name: null, is_closed: null, restricted: true };
                }
                return {
                    ...task,
                    task_name: hiddenTaskName ? '' : task.task_name,
                    project_name: hiddenProjectName ? null : task.project_name,
                    phase_name: hiddenPhaseName ? null : task.phase_name,
                    status_name: hiddenStatus ? null : task.status_name,
                    is_closed: hiddenStatus || hiddenIsClosed ? null : task.is_closed,
                    restricted: hiddenTaskName || hiddenProjectName || hiddenPhaseName || hiddenStatus || hiddenIsClosed,
                };
            });
        });
    } catch (error) {
        const expected = projectTaskActionErrorFrom(error);
        if (expected) {
            return expected;
        }
        console.error('Error getting linked tasks for ticket:', error);
        throw error;
    }
});

export const getTasksForPhase = withAuth(async (
    user,
    { tenant },
    phaseId: string
): Promise<{
    tasks: IProjectTask[];
    ticketLinks: { [taskId: string]: IProjectTicketLinkWithDetails[] };
    taskResources: { [taskId: string]: any[] };
    taskDependencies: { [taskId: string]: { predecessors: IProjectTaskDependency[]; successors: IProjectTaskDependency[] } };
    checklistItems: { [taskId: string]: ITaskChecklistItem[] };
    taskTags: Record<string, ITag[]>;
} | ProjectTaskActionError> => {
    try {
        const {knex: db} = await createTenantKnex();
        return await withTransaction(db, async (trx: Knex.Transaction) => {
            await checkPermission(user, 'project', 'read', trx);
            const projectId = await resolveProjectIdForPhase(trx, tenant, phaseId);
            if (!projectId) {
                throw new Error('Project phase not found');
            }
            const readDecision = await assertProjectReadAllowedById(trx, tenant, user as IUserWithRoles, projectId);
            const relatedRead = projectTaskRelatedReadMask(readDecision.redactedFields);

            const tasks = await loadAuthorizedProjectTasks(
                trx, tenant, projectId, readDecision.redactedFields, undefined, phaseId,
            );

            // Get all related data in parallel
            const taskIds = tasks.map(t => t.task_id);
            const [ticketLinksArray, taskResourcesArray, checklistItemsArray, tagsArray, predecessorsArray, successorsArray] = await Promise.all([
                taskIds.length > 0 && !relatedRead.ticketLinksHidden
                    ? ProjectTaskModel.getTaskTicketLinksForTasks(trx, tenant, taskIds)
                    : [],
                taskIds.length > 0 && !relatedRead.resourcesHidden
                    ? ProjectTaskModel.getTaskResourcesForTasks(trx, tenant, taskIds)
                    : [],
                taskIds.length > 0 && !relatedRead.checklistHidden
                    ? tenantScopedTable(trx, 'task_checklist_items', tenant)
                        .whereIn('task_id', taskIds)
                        .orderBy('order_number')
                    : [],
                taskIds.length > 0 && !relatedRead.tagsHidden
                    ? findTagsByEntityIds(taskIds, 'project_task').catch(() => [])
                    : [],
                // Fetch dependencies where task is the successor (predecessors of task)
                taskIds.length > 0 && !relatedRead.dependenciesHidden
                    ? projectTaskDependencyTaskQuery(trx, tenant)
                        .whereIn('ptd.successor_task_id', taskIds)
                        .select('ptd.*')
                    : [],
                // Fetch dependencies where task is the predecessor (successors of task)
                taskIds.length > 0 && !relatedRead.dependenciesHidden
                    ? projectTaskDependencyTaskQuery(trx, tenant)
                        .whereIn('ptd.predecessor_task_id', taskIds)
                        .select('ptd.*')
                    : []
            ]);
            const safeTagsArray = isTagActionError(tagsArray) ? [] : tagsArray;
            if (isTagActionError(tagsArray)) {
                console.warn('[getProjectTasksByPhase] Failed to load task tags:', tagsArray);
            }


            const allowedTicketIds = await filterAuthorizedTicketIds(
                trx,
                tenant,
                user as IUserWithRoles,
                ticketLinksArray.map((link) => link.ticket_id)
            );
            const authorizedTicketLinksArray = ticketLinksArray.map((link) =>
                applyTicketLinkRestriction(link, allowedTicketIds)
            );

            // Convert arrays to maps
            const ticketLinks: { [taskId: string]: IProjectTicketLinkWithDetails[] } = {};
            const taskResources: { [taskId: string]: any[] } = {};
            const checklistItems: { [taskId: string]: ITaskChecklistItem[] } = {};
            const taskTags: Record<string, ITag[]> = {};
            const taskDependencies: { [taskId: string]: { predecessors: IProjectTaskDependency[]; successors: IProjectTaskDependency[] } } = {};

            for (const link of authorizedTicketLinksArray) {
                if (link.task_id) {
                    if (!ticketLinks[link.task_id]) {
                        ticketLinks[link.task_id] = [];
                    }
                    ticketLinks[link.task_id].push(link);
                }
            }

            for (const resource of taskResourcesArray) {
                if (resource.task_id) {
                    if (!taskResources[resource.task_id]) {
                        taskResources[resource.task_id] = [];
                    }
                    taskResources[resource.task_id].push(resource);
                }
            }

            for (const item of checklistItemsArray) {
                if (item.task_id) {
                    if (!checklistItems[item.task_id]) {
                        checklistItems[item.task_id] = [];
                    }
                    checklistItems[item.task_id].push(item);
                }
            }

            // Process predecessors (dependencies where task is the successor)
            for (const dep of predecessorsArray) {
                const taskId = dep.successor_task_id;
                if (!taskDependencies[taskId]) {
                    taskDependencies[taskId] = { predecessors: [], successors: [] };
                }
                taskDependencies[taskId].predecessors.push(dep as IProjectTaskDependency);
            }

            // Process successors (dependencies where task is the predecessor)
            for (const dep of successorsArray) {
                const taskId = dep.predecessor_task_id;
                if (!taskDependencies[taskId]) {
                    taskDependencies[taskId] = { predecessors: [], successors: [] };
                }
                taskDependencies[taskId].successors.push(dep as IProjectTaskDependency);
            }

            for (const tag of safeTagsArray) {
                const entityId = tag.tagged_id;
                if (entityId) {
                    if (!taskTags[entityId]) {
                        taskTags[entityId] = [];
                    }
                    taskTags[entityId].push(tag);
                }
            }

            return {
                tasks,
                ticketLinks, taskResources,
                taskDependencies: await projectAuthorizedTaskDependencyMap(trx, tenant, user as IUserWithRoles, taskDependencies),
                checklistItems, taskTags,
            };
        });
    } catch (error) {
        const expected = projectTaskActionErrorFrom(error);
        if (expected) {
            return expected;
        }
        console.error('Error getting tasks for phase:', error);
        throw error;
    }
});

export const addTaskResourceAction = withAuth(async (
    user,
    { tenant },
    taskId: string,
    userId: string,
    role?: string
): Promise<void | ProjectTaskActionError> => {
    try {
        const {knex: db} = await createTenantKnex();
        await withTransaction(db, async (trx: Knex.Transaction) => {
            const { publishWorkflowEvent } = projectEventsAfterCommit(trx);
            await assertTaskWritePermission(trx, tenant, user);
            const projectId = await resolveProjectIdForTask(trx, tenant, taskId);
            if (!projectId) {
                throw new Error('Project not found for task');
            }
            await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, [projectId], [
                { resource: 'task_resources', fields: ['tenant', 'assignment_id', 'task_id', 'assigned_to', 'additional_user_id', 'role', 'created_at', 'updated_at'] },
            ]);
            const access = await assertProjectReadAllowedById(trx, tenant, user as IUserWithRoles, projectId);
            await assertTaskWriteAllowedOnProject(trx, tenant, user as IUserWithRoles, projectId, access);
            await assertTaskAssigneesInActorProjection(trx, tenant, user, [userId], access);
            await ProjectTaskModel.addTaskResource(trx, tenant, taskId, userId, role);

            // When adding additional resource, publish task additional agent assigned event
            const task = await ProjectTaskModel.getTaskById(trx, tenant, taskId);
            if (task) {
                const phase = await ProjectModel.getPhaseById(trx, tenant, task.phase_id);
                if (phase) {
                    await publishWorkflowEvent({
                        eventType: 'PROJECT_TASK_ADDITIONAL_AGENT_ASSIGNED',
                        payload: buildProjectTaskAdditionalAgentAssignedPayload({
                            projectId: phase.project_id,
                            taskId,
                            primaryAgentId: task.assigned_to || userId,
                            additionalAgentId: userId,
                            assignedByUserId: user.user_id,
                        }),
                        ctx: {
                            tenantId: tenant,
                            actor: { actorType: 'USER', actorUserId: user.user_id },
                        },
                    });
                }
            }
        });
    } catch (error) {
        const expected = projectTaskActionErrorFrom(error);
        if (expected) {
            return expected;
        }
        console.error('Error adding task resource:', error);
        throw error;
    }
});

// Batched equivalent of addTaskResourceAction: inserts every missing resource in a
// single transaction, then emits one PROJECT_TASK_ADDITIONAL_AGENT_ASSIGNED event
// per added agent (same per-agent contract as the single-add path). Returns the
// task's resources so callers refetch once instead of per member.
export const addTaskResourcesAction = withAuth(async (
    user,
    { tenant },
    taskId: string,
    userIds: string[],
    role?: string
): Promise<any[] | ProjectTaskActionError> => {
    try {
        const {knex: db} = await createTenantKnex();
        const { resources, added, projectId, primaryAgentId } = await withTransaction(db, async (trx: Knex.Transaction) => {
            await assertTaskWritePermission(trx, tenant, user);
            const projectId = await resolveProjectIdForTask(trx, tenant, taskId);
            if (!projectId) {
                throw new Error('Project not found for task');
            }
            await assertProjectReadAllowedById(trx, tenant, user as IUserWithRoles, projectId);
            await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, [projectId], [
                { resource: 'task_resources', fields: ['tenant', 'assignment_id', 'task_id', 'assigned_to', 'additional_user_id', 'role', 'created_at', 'updated_at'] },
            ]);
            const access = await assertProjectReadAllowedById(trx, tenant, user as IUserWithRoles, projectId);
            await assertTaskWriteAllowedOnProject(trx, tenant, user as IUserWithRoles, projectId, access);
            await assertTaskAssigneesInActorProjection(trx, tenant, user, userIds, access);

            const task = await tenantScopedTable(trx, 'project_tasks', tenant)
                .where({ task_id: taskId })
                .first();
            if (!task) {
                throw new Error('Task not found');
            }

            const wanted = Array.from(new Set(userIds.filter(Boolean)));
            const existing = await tenantScopedTable(trx, 'task_resources', tenant)
                .where({ task_id: taskId })
                .whereIn('additional_user_id', wanted)
                .select('additional_user_id');
            const existingIds = new Set(existing.map((row: { additional_user_id: string }) => row.additional_user_id));

            // A user can't be both the primary and an additional agent
            // (CHECK assigned_to != additional_user_id); also skip rows already present.
            const primaryAgentId = task.assigned_to as string | null;
            const toInsert = wanted.filter((id) => id !== primaryAgentId && !existingIds.has(id));

            // Human-work guard: only the resources this write adds.
            await assertHumanWorkAssignee(trx, tenant, toInsert, { kind: 'project_task', taskId });

            if (toInsert.length > 0) {
                await tenantScopedTable(trx, 'task_resources', tenant).insert(
                    toInsert.map((userId) => ({
                        tenant,
                        task_id: taskId,
                        assigned_to: primaryAgentId || userId,
                        additional_user_id: userId,
                        role: role || null
                    }))
                );
            }

            const resources = await ProjectTaskModel.getTaskResources(trx, tenant, taskId);
            return { resources, added: toInsert, projectId, primaryAgentId };
        });

        // Emit per-agent events after commit so subscribers see the committed rows.
        for (const userId of added) {
            await publishWorkflowEventNow({
                eventType: 'PROJECT_TASK_ADDITIONAL_AGENT_ASSIGNED',
                payload: buildProjectTaskAdditionalAgentAssignedPayload({
                    projectId,
                    taskId,
                    primaryAgentId: primaryAgentId || userId,
                    additionalAgentId: userId,
                    assignedByUserId: user.user_id,
                }),
                ctx: {
                    tenantId: tenant,
                    actor: { actorType: 'USER', actorUserId: user.user_id },
                },
            });
        }

        return resources;
    } catch (error) {
        const expected = projectTaskActionErrorFrom(error);
        if (expected) {
            return expected;
        }
        console.error('Error adding task resources:', error);
        throw error;
    }
});

export const assignTeamToProjectTask = withAuth(async (
    user,
    { tenant },
    taskId: string,
    teamId: string
): Promise<void | ProjectTaskActionError> => {
    try {
        const {knex: db} = await createTenantKnex();
        const eventData = await withTransaction(db, async (trx: Knex.Transaction) => {
            await checkPermission(user, 'project', 'update', trx);

            const task = await tenantScopedTable(trx, 'project_tasks', tenant)
                .where({ task_id: taskId })
                .first();
            if (!task) {
                throw new Error('Task not found');
            }
            const projectId = await resolveProjectIdForTask(trx, tenant, taskId);
            if (!projectId) {
                throw new Error('Project not found for task');
            }
            await assertProjectReadAllowedById(trx, tenant, user as IUserWithRoles, projectId);
            await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, [projectId], [
                { resource: 'project_tasks', fields: ['assigned_team_id', 'assigned_to', 'updated_at'] },
                { resource: 'task_resources', fields: ['tenant', 'assignment_id', 'task_id', 'assigned_to', 'additional_user_id', 'role', 'created_at', 'updated_at'] },
            ]);

            const team = await tenantScopedTable(trx, 'teams', tenant)
                .where({ team_id: teamId })
                .first();
            if (!team) {
                throw new Error('Team not found');
            }
            if (!team.manager_id) {
                throw new Error('Team lead not found');
            }

            // Resolve project_id via phase
            const phase = task.phase_id
                ? await tenantScopedTable(trx, 'project_phases', tenant)
                    .where({ phase_id: task.phase_id })
                    .select('project_id')
                    .first()
                : null;

            const teamMembersQuery = tenantScopedTable(trx, 'team_members', tenant);
            tenantDb(trx, tenant).tenantJoin(teamMembersQuery, 'users', 'team_members.user_id', 'users.user_id');
            const teamMembers = await teamMembersQuery
                .where({ 'team_members.team_id': teamId })
                .andWhere('users.is_inactive', false)
                .select('team_members.user_id') as Array<{ user_id: string }>;

            // Assigning a team makes that team's lead the task's primary agent,
            // overwriting any previous primary (e.g. the prior team's lead).
            const assignedTo: string = team.manager_id;

            // Human-work guard: the new primary agent (team lead) is set by this write.
            await assertHumanWorkAssignee(trx, tenant, [assignedTo], { kind: 'project_task', taskId });

            // The new lead can't be both primary and an additional resource
            // (CHECK assigned_to != additional_user_id + unique index), so drop
            // any existing resource row for them before promoting to primary.
            await tenantScopedTable(trx, 'task_resources', tenant)
                .where({ task_id: taskId, additional_user_id: assignedTo })
                .delete();

            await tenantScopedTable(trx, 'project_tasks', tenant)
                .where({ task_id: taskId })
                .update({
                    assigned_team_id: teamId,
                    assigned_to: assignedTo,
                    updated_at: new Date()
                });

            const memberIds = teamMembers
                .map((member: { user_id: string }) => member.user_id)
                .filter((userId: string) => userId && userId !== assignedTo);

            if (memberIds.length > 0) {
                const existingResources = await tenantScopedTable(trx, 'task_resources', tenant)
                    .where({ task_id: taskId })
                    .whereIn('additional_user_id', memberIds)
                    .select('additional_user_id') as Array<{ additional_user_id: string }>;

                const existingIds = new Set(existingResources.map((row: { additional_user_id: string }) => row.additional_user_id));
                const toInsert = memberIds.filter((userId) => !existingIds.has(userId));

                // Human-work guard: only the resources this write adds.
                await assertHumanWorkAssignee(trx, tenant, toInsert, { kind: 'project_task', taskId });

                if (toInsert.length > 0) {
                    await tenantScopedTable(trx, 'task_resources', tenant).insert(
                        toInsert.map((userId) => ({
                            tenant,
                            task_id: taskId,
                            assigned_to: assignedTo,
                            additional_user_id: userId,
                            role: 'team_member'
                        }))
                    );
                }
            }

            return {
                projectId: phase?.project_id,
                assignedTo,
            };
        });

        // Emit event after transaction commits so subscribers can see the data
        if (eventData?.projectId) {
            const occurredAt = new Date();
            await publishWorkflowEventNow({
                eventType: 'PROJECT_TASK_ASSIGNED',
                ctx: {
                    tenantId: tenant,
                    occurredAt,
                    actor: { actorType: 'USER' as const, actorUserId: user.user_id },
                },
                payload: buildProjectTaskAssignedPayload({
                    projectId: eventData.projectId,
                    taskId,
                    assignedToId: teamId,
                    assignedToType: 'team',
                    assignedByUserId: user.user_id,
                    assignedByName: user.first_name && user.last_name ? `${user.first_name} ${user.last_name}` : undefined,
                    assignedAt: occurredAt,
                }),
            });
        }
    } catch (error) {
        const expected = projectTaskActionErrorFrom(error);
        if (expected) {
            return expected;
        }
        console.error('Error assigning team to project task:', error);
        throw error;
    }
});

export type RemoveTeamFromProjectTaskMode = 'remove_all' | 'keep_all' | 'selective';

export interface RemoveTeamFromProjectTaskOptions {
    mode: RemoveTeamFromProjectTaskMode;
    keepUserIds?: string[];
}

export const removeTeamFromProjectTask = withAuth(async (
    user,
    { tenant },
    taskId: string,
    options: RemoveTeamFromProjectTaskOptions
): Promise<void | ProjectTaskActionError> => {
    try {
        const {knex: db} = await createTenantKnex();
        await withTransaction(db, async (trx: Knex.Transaction) => {
            await checkPermission(user, 'project', 'update', trx);

            const task = await tenantScopedTable(trx, 'project_tasks', tenant)
                .where({ task_id: taskId })
                .first();
            if (!task) {
                throw new Error('Task not found');
            }
            const projectId = await resolveProjectIdForTask(trx, tenant, taskId);
            if (!projectId) {
                throw new Error('Project not found for task');
            }
            await assertProjectReadAllowedById(trx, tenant, user as IUserWithRoles, projectId);
            await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, [projectId], [
                { resource: 'project_tasks', fields: ['assigned_team_id', 'assigned_to', 'updated_at'] },
                { resource: 'task_resources', fields: ['tenant', 'assignment_id', 'task_id', 'assigned_to', 'additional_user_id', 'role', 'created_at', 'updated_at'] },
            ]);

            // Resolve the team's lead so we know whether removing the team should
            // also vacate the primary agent slot it filled.
            const removedTeam = task.assigned_team_id
                ? await tenantScopedTable(trx, 'teams', tenant)
                    .where({ team_id: task.assigned_team_id })
                    .first()
                : null;
            const teamLeadId: string | null = removedTeam?.manager_id ?? null;

            const mode = options.mode;
            if (mode === 'remove_all') {
                await tenantScopedTable(trx, 'task_resources', tenant)
                    .where({ task_id: taskId, role: 'team_member' })
                    .delete();
            } else if (mode === 'selective') {
                const keepIds = options.keepUserIds ?? [];
                await tenantScopedTable(trx, 'task_resources', tenant)
                    .where({ task_id: taskId, role: 'team_member' })
                    .whereNotIn('additional_user_id', keepIds)
                    .delete();
                // Kept members are now individual agents — clear the team_member role
                // so they don't get swept up by a future remove_all.
                if (keepIds.length > 0) {
                    await tenantScopedTable(trx, 'task_resources', tenant)
                        .where({ task_id: taskId, role: 'team_member' })
                        .whereIn('additional_user_id', keepIds)
                        .update({ role: null });
                }
            } else if (mode === 'keep_all') {
                // Keep every member but drop the team_member role so the rows are
                // treated as plain additional agents from now on.
                await tenantScopedTable(trx, 'task_resources', tenant)
                    .where({ task_id: taskId, role: 'team_member' })
                    .update({ role: null });
            }

            // 'remove_all' takes the whole team off the task, including its lead,
            // so clear the primary agent when it's that lead. 'keep_all' and
            // 'selective' keep people assigned, so the lead stays as primary.
            const clearPrimary = mode === 'remove_all' && !!teamLeadId && task.assigned_to === teamLeadId;

            await tenantScopedTable(trx, 'project_tasks', tenant)
                .where({ task_id: taskId })
                .update({
                    assigned_team_id: null,
                    ...(clearPrimary ? { assigned_to: null } : {}),
                    updated_at: new Date()
                });
        });
    } catch (error) {
        const expected = projectTaskActionErrorFrom(error);
        if (expected) {
            return expected;
        }
        console.error('Error removing team from project task:', error);
        throw error;
    }
});

export const removeTaskResourceAction = withAuth(async (
    user,
    { tenant },
    assignmentId: string
): Promise<void | ProjectTaskActionError> => {
    try {
        const {knex: db} = await createTenantKnex();
        await withTransaction(db, async (trx: Knex.Transaction) => {
            await checkPermission(user, 'project', 'update', trx);
            const projectId = await resolveProjectIdForTaskResourceAssignment(trx, tenant, assignmentId);
            if (!projectId) {
                throw new Error('Project not found for task resource assignment');
            }
            await assertProjectReadAllowedById(trx, tenant, user as IUserWithRoles, projectId);
            await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, [projectId], [
                { resource: 'task_resources', fields: ['tenant', 'assignment_id', 'task_id', 'assigned_to', 'additional_user_id', 'role', 'created_at', 'updated_at'] },
            ]);
            await ProjectTaskModel.removeTaskResource(trx, tenant, assignmentId);
        });
    } catch (error) {
        const expected = projectTaskActionErrorFrom(error);
        if (expected) {
            return expected;
        }
        console.error('Error removing task resource:', error);
        throw error;
    }
});

export const getTaskResourcesAction = withAuth(async (
    user,
    { tenant },
    taskId: string
): Promise<any[] | ProjectTaskActionError> => {
    try {
        const {knex: db} = await createTenantKnex();
        return await withTransaction(db, async (trx: Knex.Transaction) => {
            await checkPermission(user, 'project', 'read', trx);
            const projectId = await resolveProjectIdForTask(trx, tenant, taskId);
            if (!projectId) {
                throw new Error('Project not found for task');
            }
            const readDecision = await assertProjectReadAllowedById(trx, tenant, user as IUserWithRoles, projectId);
            if (projectTaskRelatedReadMask(readDecision.redactedFields).resourcesHidden) return [];
            return await ProjectTaskModel.getTaskResources(trx, tenant, taskId);
        });
    } catch (error) {
        const expected = projectTaskActionErrorFrom(error);
        if (expected) {
            return expected;
        }
        console.error('Error getting task resources:', error);
        throw error;
    }
});

export const deleteTaskTicketLinkAction = withAuth(async (
    user,
    { tenant },
    linkId: string
): Promise<void | ProjectTaskActionError> => {
    try {
        const {knex: db} = await createTenantKnex();
        await withTransaction(db, async (trx: Knex.Transaction) => {
            await checkPermission(user, 'project', 'update', trx);
            const projectId = await resolveProjectIdForTaskTicketLink(trx, tenant, linkId);
            if (!projectId) {
                throw new Error('Project not found for task ticket link');
            }
            const link = await tenantScopedTable(trx, 'project_ticket_links', tenant).where({ link_id: linkId }).first();
            if (!link) throw new Error('Project not found for task ticket link');
            await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, [projectId], [
                { resource: 'project_ticket_links', fields: ['project_id', 'phase_id', 'task_id', 'ticket_id', 'bill_under_project'] },
            ]);
            await ProjectTaskModel.deleteTaskTicketLink(trx, tenant, linkId);
        });
    } catch (error) {
        const expected = projectTaskActionErrorFrom(error);
        if (expected) {
            return expected;
        }
        console.error('Error deleting ticket link:', error);
        throw error;
    }
});

export const deleteTaskTicketLinksByTicketIdAction = withAuth(async (
    user,
    { tenant },
    ticketId: string
): Promise<void | ProjectTaskActionError> => {
    try {
        const {knex: db} = await createTenantKnex();
        await withTransaction(db, async (trx: Knex.Transaction) => {
            await checkPermission(user, 'project', 'update', trx);
            await assertTicketReadAllowedById(trx, tenant, user as IUserWithRoles, ticketId);
            const projectIds = await resolveProjectIdsForTicket(trx, tenant, ticketId);
            if (projectIds.length > 0) {
                await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, projectIds, [
                    { resource: 'project_ticket_links', fields: ['project_id', 'phase_id', 'task_id', 'ticket_id', 'bill_under_project'] },
                ]);
            }
            await ProjectTaskModel.deleteTaskTicketLinksByTicketId(trx, tenant, ticketId);
        });
    } catch (error) {
        const expected = projectTaskActionErrorFrom(error);
        if (expected) {
            return expected;
        }
        console.error('Error deleting ticket links by ticket_id:', error);
        throw error;
    }
});

export const moveTaskToPhase = withAuth(async (
    user,
    { tenant },
    taskId: string,
    newPhaseId: string,
    newStatusMappingId?: string,
    targetProjectId?: string,
    beforeTaskId?: string | null,
    afterTaskId?: string | null
): Promise<IProjectTask | null | ProjectTaskActionError> => {
    try {
        const {knex: db} = await createTenantKnex();

        return await withTransaction(db, async (trx: Knex.Transaction) => {
            const { publishWorkflowEvent } = projectEventsAfterCommit(trx);
            await checkPermission(user, 'project', 'update', trx);

            // Get the existing task to preserve its data
            const existingTask = await ProjectTaskModel.getTaskById(trx, tenant, taskId);
            if (!existingTask) {
                throw new Error('Task not found');
            }
            const sourceProjectId = await resolveProjectIdForPhase(trx, tenant, existingTask.phase_id);
            if (!sourceProjectId) {
                throw new Error('Project not found for source task');
            }
            await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, sourceProjectId, 'update');

            // Get the new phase to access its project and WBS code
            const newPhase = await ProjectModel.getPhaseById(trx, tenant, newPhaseId);
            if (!newPhase) {
                throw new Error('Target phase not found');
            }
            await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, newPhase.project_id, 'update');

            const moveDecisions = await authorizeProjectsByIds(
                trx, tenant, user as IUserWithRoles, [...new Set([sourceProjectId, newPhase.project_id])],
            );
            for (const { redactedFields } of moveDecisions) {
                if (newStatusMappingId) {
                    assertTaskFieldsWritable({}, { project_status_mapping_id: newStatusMappingId }, redactedFields);
                }
                if (existingTask.phase_id !== newPhaseId && projectTaskHiddenFields(redactedFields).has('wbs_code')) {
                    return permissionError(
                        'You don’t have permission to move this task because phase numbering is restricted. Contact your administrator for access.',
                        MOVE_TASK_NUMBERING_PERMISSION_KEY,
                    );
                }
            }

            await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, [sourceProjectId, newPhase.project_id], [
                { resource: 'project_tasks', fields: ['phase_id', 'wbs_code', 'project_status_mapping_id', 'order_key', 'task_name', 'description', 'description_rich_text', 'assigned_to', 'estimated_hours', 'actual_hours', 'due_date', 'updated_at'] },
                { resource: 'project_ticket_links', fields: ['project_id', 'phase_id'] },
                { resource: 'project_status_mappings', fields: ['project_status_mapping_id', 'tenant', 'project_id', 'phase_id', 'standard_status_id', 'is_standard', 'custom_name', 'display_order', 'is_visible', 'created_at', 'updated_at'] },
            ]);

            const crossProject = sourceProjectId !== newPhase.project_id;
            let finalStatusMappingId = existingTask.project_status_mapping_id;
            if (newStatusMappingId !== undefined || existingTask.phase_id !== newPhaseId) {
                let targetPhaseMappings = await getEffectiveProjectStatusMappings(trx, tenant, newPhase.project_id, newPhaseId);
                if (newStatusMappingId !== undefined) {
                    if (!targetPhaseMappings.some(mapping => mapping.project_status_mapping_id === newStatusMappingId)) {
                        throw new Error('Target status not found');
                    }
                    finalStatusMappingId = newStatusMappingId;
                } else {
                    const currentMapping = await getProjectStatusMappingDetails(trx, tenant, existingTask.project_status_mapping_id);
                    if (!currentMapping) throw new Error('Current status mapping not found');

                    // Bootstrap project defaults only when the destination phase has no effective statuses.
                    if (crossProject && targetPhaseMappings.length === 0) {
                        const standardStatuses = await ProjectModel.getStandardStatusesByType(trx, tenant, 'project_task');
                        for (const status of standardStatuses) {
                            await ProjectModel.addProjectStatusMapping(trx, tenant, newPhase.project_id, {
                                standard_status_id: status.standard_status_id,
                                is_standard: true,
                                custom_name: null,
                                display_order: status.display_order,
                                is_visible: true,
                            });
                        }
                        targetPhaseMappings = await getEffectiveProjectStatusMappings(trx, tenant, newPhase.project_id, newPhaseId);
                    }

                    const resolvedMapping = crossProject
                        ? targetPhaseMappings.find(mapping => currentMapping.is_standard
                            ? mapping.is_standard && currentMapping.standard_status_id != null
                                && mapping.standard_status_id === currentMapping.standard_status_id
                            : !mapping.is_standard && mapping.status_name === currentMapping.status_name
                        ) ?? targetPhaseMappings[0]
                        : resolveSameProjectTargetStatusMapping(currentMapping, targetPhaseMappings);
                    if (!resolvedMapping) throw new Error('No valid status mappings found in target phase');
                    finalStatusMappingId = resolvedMapping.project_status_mapping_id;
                }
            }

            const targetMapping = await ProjectModel.getProjectStatusMapping(trx, tenant, finalStatusMappingId);
            if (!targetMapping || targetMapping.project_id !== newPhase.project_id
                || (targetMapping.phase_id !== null && targetMapping.phase_id !== newPhaseId)) {
                throw new Error('Target status mapping not associated with target phase');
            }

            // Generate new WBS code for the task
            const newWbsCode = existingTask.phase_id === newPhaseId
                ? existingTask.wbs_code
                : await ProjectModel.generateNextWbsCode(trx, tenant, newPhase.wbs_code);

            // Get order key for new position
            let beforeKey: string | null = null;
            let afterKey: string | null = null;

            if (beforeTaskId) {
                const beforeTask = await tenantScopedTable(trx, 'project_tasks', tenant)
                    .where({ task_id: beforeTaskId })
                    .select('order_key', 'phase_id', 'project_status_mapping_id')
                    .first();
                if (!beforeTask || beforeTask.phase_id !== newPhaseId || beforeTask.project_status_mapping_id !== finalStatusMappingId) {
                    throw new Error('Task reorder neighbor must belong to the target phase and status');
                }
                beforeKey = beforeTask?.order_key || null;
            }

            if (afterTaskId) {
                const afterTask = await tenantScopedTable(trx, 'project_tasks', tenant)
                    .where({ task_id: afterTaskId })
                    .select('order_key', 'phase_id', 'project_status_mapping_id')
                    .first();
                if (!afterTask || afterTask.phase_id !== newPhaseId || afterTask.project_status_mapping_id !== finalStatusMappingId) {
                    throw new Error('Task reorder neighbor must belong to the target phase and status');
                }
                afterKey = afterTask?.order_key || null;
            }

            // If no position specified, add to end of target status
            if (!beforeKey && !afterKey) {
                const lastTask = await tenantScopedTable(trx, 'project_tasks', tenant)
                    .where({
                        phase_id: newPhaseId,
                        project_status_mapping_id: finalStatusMappingId
                    })
                    .orderBy('order_key', 'desc')
                    .first();
                beforeKey = lastTask?.order_key || null;
            }

            const newOrderKey = OrderingService.generateKeyForPosition(beforeKey, afterKey);

            const updateData: any = {
                phase_id: newPhaseId,
                wbs_code: newWbsCode,
                project_status_mapping_id: finalStatusMappingId,
                order_key: newOrderKey,
                updated_at: trx.fn.now()
            };


            const [updatedTask] = await tenantScopedTable(trx, 'project_tasks', tenant)
                .where('task_id', taskId)
                .update(updateData)
                .returning('*');

            // Update all ticket links to point to new project and phase
            await tenantScopedTable(trx, 'project_ticket_links', tenant)
                .where('task_id', taskId)
                .update({
                    project_id: newPhase.project_id,
                    phase_id: newPhaseId
                });

            // If this is a cross-project move, update ticket links
            if (crossProject) {
                const ticketLinks = await ProjectTaskModel.getTaskTicketLinks(trx, tenant, taskId);
                for (const link of ticketLinks) {
                    await ProjectTaskModel.updateTaskTicketLink(trx, tenant, link.link_id, {
                        project_id: newPhase.project_id,
                        phase_id: newPhaseId
                    });
                }
            }

            // A phase move is a task update: emit PROJECT_TASK_UPDATED with a
            // rich {previous,new} diff so the webhook delivers a meaningful
            // changes body (search treats `changes` opaquely either way).
            const moveChanges = buildProjectTaskWebhookChanges(
                existingTask,
                updatedTask,
                ['phase_id', 'project_status_mapping_id']
            );
            if (Object.keys(moveChanges).length > 0) {
                await publishWorkflowEvent({
                    eventType: 'PROJECT_TASK_UPDATED',
                    payload: buildProjectTaskUpdatedPayload({
                        projectId: newPhase.project_id,
                        phaseId: newPhaseId,
                        taskId,
                        userId: user.user_id,
                        changes: moveChanges,
                    }),
                    ctx: {
                        tenantId: tenant,
                        actor: { actorType: 'USER', actorUserId: user.user_id },
                    },
                });
            }

            if (!await hasPermission(user, 'project', 'read', trx)) return null;
            const destination = moveDecisions.find(({ project }) => project.project_id === newPhase.project_id);
            if (!destination?.allowed || projectIdentityHidden(destination.redactedFields)) return null;
            const [task] = await loadAuthorizedProjectTasks(trx, tenant, newPhase.project_id, destination.redactedFields, [taskId]);
            return task ?? null;
        });
    } catch (error) {
        const expected = projectTaskActionErrorFrom(error);
        if (expected) {
            return expected;
        }
        console.error('Error moving task to new phase:', error);
        throw error;
    }
});

// New function starts here
export const duplicateTaskToPhase = withAuth(async (
    user,
    { tenant },
    originalTaskId: string,
    newPhaseId: string,
    options?: {
        newStatusMappingId?: string;
        duplicatePrimaryAssignee?: boolean;
        duplicateAdditionalAssignees?: boolean;
        duplicateChecklist?: boolean;
        duplicateTicketLinks?: boolean;
    }
): Promise<IProjectTask | ProjectTaskActionError> => {
    try {
        const {knex: db} = await createTenantKnex();

        return await withTransaction(db, async (trx: Knex.Transaction) => {
            const { publishWorkflowEvent } = projectEventsAfterCommit(trx);
            // Use 'create' permission as we are creating a new task entity
            await checkPermission(user, 'project', 'create', trx);

            // 1. Fetch original task, new phase, and current phase
            const originalTask = await ProjectTaskModel.getTaskById(trx, tenant, originalTaskId);
            if (!originalTask) {
                throw new Error('Original task not found');
            }
            const sourceProjectId = await resolveProjectIdForPhase(trx, tenant, originalTask.phase_id);
            if (!sourceProjectId) {
                throw new Error('Project not found for source task');
            }
            await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, sourceProjectId, 'update');

            const newPhase = await ProjectModel.getPhaseById(trx, tenant, newPhaseId);
            if (!newPhase) {
                throw new Error('Target phase not found');
            }
            await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, newPhase.project_id, 'update');

            const currentPhase = await ProjectModel.getPhaseById(trx, tenant, originalTask.phase_id);
            if (!currentPhase) {
                throw new Error('Current phase of original task not found');
            }

            await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, [newPhase.project_id], [
                { resource: 'project_tasks', fields: ['task_id', 'tenant', 'phase_id', 'wbs_code', 'project_status_mapping_id', 'order_key', 'task_name', 'description', 'description_rich_text', 'start_date', 'due_date', 'estimated_hours', 'actual_hours', 'assigned_to', 'service_id', 'task_type_key', 'created_at', 'updated_at'] },
                ...(options?.duplicateChecklist ? [{ resource: 'task_checklist_items' as const, fields: ['checklist_item_id', 'tenant', 'task_id', 'item_name', 'description', 'assigned_to', 'completed', 'due_date', 'order_number', 'created_at', 'updated_at'] }] : []),
                ...(options?.duplicateAdditionalAssignees ? [{ resource: 'task_resources' as const, fields: ['assignment_id', 'tenant', 'task_id', 'assigned_to', 'additional_user_id', 'role', 'created_at', 'updated_at'] }] : []),
                ...(options?.duplicateTicketLinks ? [{ resource: 'project_ticket_links' as const, fields: ['link_id', 'tenant', 'project_id', 'phase_id', 'task_id', 'ticket_id', 'bill_under_project', 'created_at', 'updated_at'] }] : []),
                { resource: 'project_status_mappings', fields: ['project_status_mapping_id', 'tenant', 'project_id', 'phase_id', 'standard_status_id', 'is_standard', 'custom_name', 'display_order', 'is_visible', 'created_at', 'updated_at'] },
            ]);

            // 2. Determine finalStatusMappingId (reuse logic from moveTaskToPhase)
            let finalStatusMappingId = options?.newStatusMappingId || originalTask.project_status_mapping_id;

            // If moving to a different project and no specific status mapping is provided
            if (currentPhase.project_id !== newPhase.project_id && !options?.newStatusMappingId) {
                const currentMapping = await ProjectModel.getProjectStatusMapping(trx, tenant, originalTask.project_status_mapping_id);
                if (!currentMapping) {
                    // Fallback if current mapping is somehow invalid, use the first available in target project
                    console.warn(`Current status mapping ${originalTask.project_status_mapping_id} not found for task ${originalTaskId}. Falling back.`);
                    const newProjectMappings = await ProjectModel.getProjectStatusMappings(trx, tenant, newPhase.project_id);
                     if (!newProjectMappings || newProjectMappings.length === 0) {
                         // Handle case where target project has no mappings (should ideally not happen if defaults exist)
                         // Attempt to create default mappings (similar logic as in moveTaskToPhase)
                         const standardStatuses = await ProjectModel.getStandardStatusesByType(trx, tenant, 'project_task');
                         for (const status of standardStatuses) {
                             await ProjectModel.addProjectStatusMapping(trx, tenant, newPhase.project_id, {
                                 standard_status_id: status.standard_status_id,
                                 is_standard: true,
                                 custom_name: null,
                                 display_order: status.display_order,
                                 is_visible: true,
                             });
                         }
                         const updatedMappings = await ProjectModel.getProjectStatusMappings(trx, tenant, newPhase.project_id);
                         if (!updatedMappings || updatedMappings.length === 0) {
                             throw new Error('Target project has no status mappings after default mapping bootstrap.');
                         }
                         finalStatusMappingId = updatedMappings[0].project_status_mapping_id; // Use the first created one
                     } else {
                        finalStatusMappingId = newProjectMappings[0].project_status_mapping_id; // Use first available
                     }
                } else {
                    const newProjectMappings = await ProjectModel.getProjectStatusMappings(trx, tenant, newPhase.project_id);
                    if (!newProjectMappings || newProjectMappings.length === 0) {
                         // Attempt to create default mappings
                         const standardStatuses = await ProjectModel.getStandardStatusesByType(trx, tenant, 'project_task');
                         for (const status of standardStatuses) {
                             await ProjectModel.addProjectStatusMapping(trx, tenant, newPhase.project_id, {
                                 standard_status_id: status.standard_status_id,
                                 is_standard: true,
                                 custom_name: null,
                                 display_order: status.display_order,
                                 is_visible: true,
                             });
                         }
                         const updatedMappings = await ProjectModel.getProjectStatusMappings(trx, tenant, newPhase.project_id);
                         if (!updatedMappings || updatedMappings.length === 0) {
                             throw new Error('Target project has no status mappings after default mapping bootstrap.');
                         }
                         finalStatusMappingId = updatedMappings[0].project_status_mapping_id;
                    } else {
                        let equivalentMapping: IProjectStatusMapping | undefined;

                        if (currentMapping.is_standard && currentMapping.standard_status_id) {
                            equivalentMapping = newProjectMappings.find(m =>
                                m.is_standard && m.standard_status_id === currentMapping.standard_status_id
                            );
                        } else if (currentMapping.status_id) {
                            const currentStatus = await ProjectModel.getCustomStatus(trx, tenant, currentMapping.status_id);
                            if (currentStatus) {
                                equivalentMapping = newProjectMappings.find(m =>
                                    !m.is_standard && m.custom_name === currentMapping.custom_name
                                );
                            }
                        }

                        if (!equivalentMapping) {
                            equivalentMapping = newProjectMappings[0]; // Fallback to first available
                        }
                        finalStatusMappingId = equivalentMapping.project_status_mapping_id;
                    }
                }
            } else if (currentPhase.project_id === newPhase.project_id && !options?.newStatusMappingId) {
                 // If staying in the same project and no status provided, keep the original task's status mapping ID
                 finalStatusMappingId = originalTask.project_status_mapping_id;
            }
            // If options.newStatusMappingId is provided, it's already set as finalStatusMappingId

            const targetMapping = await ProjectModel.getProjectStatusMapping(trx, tenant, finalStatusMappingId);
            if (!targetMapping || targetMapping.project_id !== newPhase.project_id
                || (targetMapping.phase_id !== null && targetMapping.phase_id !== newPhaseId)) {
                throw new Error('Target status mapping not associated with target phase');
            }

            // 3. Get order key for end of target status
            const lastTask = await tenantScopedTable(trx, 'project_tasks', tenant)
                .where({
                    phase_id: newPhaseId,
                    project_status_mapping_id: finalStatusMappingId,
                })
                .orderBy('order_key', 'desc')
                .first();

            const orderKey = OrderingService.generateKeyForPosition(
                lastTask?.order_key || null,
                null
            );

            // 4. Prepare new task data
            const newTaskData: Omit<IProjectTask, 'task_id' | 'phase_id' | 'wbs_code' | 'created_at' | 'updated_at' | 'tenant' | 'actual_hours'> = {
                task_name: originalTask.task_name + ' (Copy)', // Add (Copy) suffix
                description: originalTask.description,
                description_rich_text: originalTask.description_rich_text,
                start_date: originalTask.start_date,
                due_date: originalTask.due_date,
                estimated_hours: originalTask.estimated_hours,
                assigned_to: options?.duplicatePrimaryAssignee ? originalTask.assigned_to : null,
                project_status_mapping_id: finalStatusMappingId,
                order_key: orderKey,
                task_type_key: originalTask.task_type_key || 'task',
                // Fields omitted: task_id, phase_id, wbs_code, created_at, updated_at, tenant (handled by model)
            };

            // 5. Create the new task
            const newTask = await ProjectTaskModel.addTask(trx, tenant, newPhaseId, newTaskData);
            await associateCopiedTaskDescriptionImages(trx, tenant, user, newTask.task_id, newTaskData, undefined, undefined, { identify: () => resolveMeetingDocumentBrowserActor(user!, tenant) });

            // 5. Optionally duplicate related data
            // Duplicate Checklist Items
            if (options?.duplicateChecklist) {
                const originalChecklistItems = await ProjectTaskModel.getChecklistItems(trx, tenant, originalTaskId);
                for (const item of originalChecklistItems) {
                    // Omit IDs, task_id, timestamps, tenant
                    const newItemData = omit(item, ['checklist_item_id', 'task_id', 'created_at', 'updated_at', 'tenant']);
                    await ProjectTaskModel.addChecklistItem(trx, tenant, newTask.task_id, newItemData);
                }
            }

            // Duplicate Additional Assignees (Task Resources)
            if (options?.duplicateAdditionalAssignees) {
                const originalResources = await ProjectTaskModel.getTaskResources(trx, tenant, originalTaskId);
                for (const resource of originalResources) {
                    try {
                        // addTaskResource expects taskId, userId, role
                        await ProjectTaskModel.addTaskResource(trx, tenant, newTask.task_id, resource.additional_user_id, resource.role || undefined);
                    } catch (resourceError) {
                        console.error(`Failed to duplicate task resource for user ${resource.additional_user_id}:`, resourceError);
                    }
                }
            }

            // Duplicate Ticket Links
            if (options?.duplicateTicketLinks) {
                const originalTicketLinks = await ProjectTaskModel.getTaskTicketLinks(trx, tenant, originalTaskId);
                const allowedTicketIds = await filterAuthorizedTicketIds(
                    trx,
                    tenant,
                    user as IUserWithRoles,
                    originalTicketLinks.map((link) => link.ticket_id)
                );
                for (const link of originalTicketLinks) {
                    if (!allowedTicketIds.has(link.ticket_id)) {
                        continue;
                    }
                    // addTaskTicketLink expects projectId, taskId, ticketId, phaseId.
                    // A reference-only link stays reference-only on the copy:
                    // duplicating a task must never start billing its time.
                    await ProjectTaskModel.addTaskTicketLink(
                        trx,
                        tenant,
                        newPhase.project_id,
                        newTask.task_id,
                        link.ticket_id,
                        newPhaseId,
                        link.bill_under_project ?? true
                    );
                }
            }

            const occurredAt = newTask.created_at instanceof Date ? newTask.created_at : new Date();
            const ctx = {
                tenantId: tenant,
                occurredAt,
                actor: { actorType: 'USER' as const, actorUserId: user.user_id },
            };
            const statusInfo = await resolveProjectStatusInfo(trx, tenant, newTask.project_status_mapping_id);

            await publishWorkflowEvent({
                eventType: 'PROJECT_TASK_CREATED',
                ctx,
                payload: buildProjectTaskCreatedPayload({
                    projectId: newPhase.project_id,
                    taskId: newTask.task_id,
                    title: newTask.task_name,
                    dueDate: newTask.due_date,
                    status: statusInfo.status,
                    createdByUserId: user.user_id,
                    createdAt: occurredAt,
                }),
            });

            if (newTask.assigned_to) {
                await publishWorkflowEvent({
                    eventType: 'PROJECT_TASK_ASSIGNED',
                    ctx,
                    payload: buildProjectTaskAssignedPayload({
                        projectId: newPhase.project_id,
                        taskId: newTask.task_id,
                        assignedToId: newTask.assigned_to,
                        assignedToType: 'user',
                        assignedByUserId: user.user_id,
                        assignedByName: user.first_name && user.last_name ? `${user.first_name} ${user.last_name}` : undefined,
                        assignedAt: occurredAt,
                    }),
                });
            }

            // 6. Return the newly created task object
            // Fetch again to potentially include relations if needed, though addTask returns the core task
            const finalNewTask = await ProjectTaskModel.getTaskById(trx, tenant, newTask.task_id);
            if (!finalNewTask) {
                throw new Error("Duplicated project task could not be reloaded after insert.");
            }
            return finalNewTask;
        });
    } catch (error) {
        const expected = projectTaskActionErrorFrom(error);
        if (expected) {
            return expected;
        }
        console.error('Error duplicating task to new phase:', error);
        throw error;
    }
});

export const getTaskWithDetails = withAuth(async (
    user,
    { tenant },
    taskId: string
): Promise<any | ProjectTaskActionError> => {
    try {
        const {knex: db} = await createTenantKnex();

        return await withTransaction(db, async (trx: Knex.Transaction) => {
            await checkPermission(user, 'project', 'read', trx);
            const projectId = await resolveProjectIdForTask(trx, tenant, taskId);
            if (!projectId) {
                throw new Error('Project not found for task');
            }
            const readDecision = await assertProjectReadAllowedById(trx, tenant, user as IUserWithRoles, projectId);
            const relatedRead = projectTaskRelatedReadMask(readDecision.redactedFields);

            // Example of proper tenant handling in JOINs:
            // Each JOIN includes an andOn clause to match tenants across tables,
            // ensuring data isolation between tenants even in complex queries
            const [projectedTask] = await loadAuthorizedProjectTasks(
                trx, tenant, projectId, readDecision.redactedFields, [taskId],
            );
            if (!projectedTask) throw new Error('Task not found');
            const taskQuery = tenantScopedTable(trx, 'project_tasks', tenant);
            const db = tenantDb(trx, tenant);
            db.tenantJoin(taskQuery, 'project_phases', 'project_tasks.phase_id', 'project_phases.phase_id', { type: 'left' });
            db.tenantJoin(
                taskQuery,
                'project_status_mappings',
                'project_tasks.project_status_mapping_id',
                'project_status_mappings.project_status_mapping_id',
                {
                    type: 'left',
                    on: (join) => join.andOn('project_status_mappings.project_id', '=', 'project_phases.project_id')
                        .andOn(function () {
                            this.onNull('project_status_mappings.phase_id')
                                .orOn('project_status_mappings.phase_id', '=', 'project_phases.phase_id');
                        }),
                }
            );
            db.tenantJoin(taskQuery, 'users as assigned_user', 'project_tasks.assigned_to', 'assigned_user.user_id', { type: 'left' });
            const taskDetails = await taskQuery
                .where('project_tasks.task_id', taskId)
                .select(
                    projectedTask.project_status_mapping_id === null
                        ? trx.raw('NULL::text as status_id')
                        : 'project_status_mappings.status_id',
                    projectedTask.assigned_to_name === null
                        ? trx.raw('NULL::text as assigned_to_first_name')
                        : 'assigned_user.first_name as assigned_to_first_name',
                    projectedTask.assigned_to_name === null
                        ? trx.raw('NULL::text as assigned_to_last_name')
                        : 'assigned_user.last_name as assigned_to_last_name',
                )
                .first();

            if (!taskDetails) throw new Error('Task not found');
            const phase = projectedTask.phase_id
                ? await loadAuthorizedProjectPhase(trx, tenant, projectedTask.phase_id, readDecision.redactedFields)
                : null;
            const task = {
                ...projectedTask,
                ...taskDetails,
                ...(phase?.project_id === projectId ? { phase_name: phase.phase_name } : { phase_name: null }),
            };

            // Get additional data needed for TaskEdit
            const [checklistItems, ticketLinks, resources] = await Promise.all([
                relatedRead.checklistHidden ? [] : ProjectTaskModel.getChecklistItems(trx, tenant, taskId),
                relatedRead.ticketLinksHidden ? [] : ProjectTaskModel.getTaskTicketLinks(trx, tenant, taskId),
                relatedRead.resourcesHidden ? [] : ProjectTaskModel.getTaskResources(trx, tenant, taskId)
            ]);

            const allowedTicketIds = await filterAuthorizedTicketIds(
                trx,
                tenant,
                user as IUserWithRoles,
                ticketLinks.map((link) => link.ticket_id)
            );
            const authorizedTicketLinks = ticketLinks.map((link) => applyTicketLinkRestriction(link, allowedTicketIds));

            return {
                ...task,
                checklist_items: checklistItems,
                ticket_links: authorizedTicketLinks,
                resources: resources
            };
        });
    } catch (error) {
        const expected = projectTaskActionErrorFrom(error);
        if (expected) {
            return expected;
        }
        console.error('Error getting task with details:', error);
        throw error;
    }
});

export const reorderTask = withAuth(async (
    user,
    { tenant },
    taskId: string,
    beforeTaskId?: string | null,
    afterTaskId?: string | null
): Promise<void | ProjectTaskActionError> => {
    try {
        const {knex: db} = await createTenantKnex();

        await withTransaction(db, async (trx: Knex.Transaction) => {
            await checkPermission(user, 'project', 'update', trx);

            // Get the task being moved
            const task = await tenantScopedTable(trx, 'project_tasks', tenant)
                .where({ task_id: taskId })
                .select('phase_id', 'project_status_mapping_id')
                .first();

            if (!task) {
                throw new Error('Task not found');
            }
            const projectId = await resolveProjectIdForPhase(trx, tenant, task.phase_id);
            if (!projectId) {
                throw new Error('Project not found for task');
            }
            await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, [projectId], [
                { resource: 'project_tasks', fields: ['order_key', 'updated_at'] },
            ]);

            const loadNeighborKey = async (neighborId?: string | null) => {
                if (!neighborId) return null;
                const neighbor = await tenantScopedTable(trx, 'project_tasks', tenant)
                    .where({ task_id: neighborId, phase_id: task.phase_id,
                        project_status_mapping_id: task.project_status_mapping_id })
                    .select('order_key').first();
                if (!neighbor || neighborId === taskId) throw new Error('Task reorder neighbor must belong to the same phase and status');
                return neighbor.order_key || null;
            };
            const generateKey = async () => OrderingService.generateKeyForPosition(
                await loadNeighborKey(beforeTaskId), await loadNeighborKey(afterTaskId));
            let newOrderKey: string;
            try {
                newOrderKey = await generateKey();
            } catch (error) {
                // Repair and retry once on this connection; a nested action would
                // wait on the lifecycle lock already held by this transaction.
                const wasFixed = await repairTaskOrderKeys(trx, tenant, task.phase_id, task.project_status_mapping_id);
                if (!wasFixed) throw error;
                newOrderKey = await generateKey();
            }
            await tenantScopedTable(trx, 'project_tasks', tenant)
                .where({ task_id: taskId })
                .update({ order_key: newOrderKey, updated_at: trx.fn.now() });
        });
    } catch (error) {
        const expected = projectTaskActionErrorFrom(error);
        if (expected) {
            return expected;
        }
        console.error('Error reordering task:', error);
        throw error;
    }
});

// Keep the old function for backward compatibility but update it to use order_key
export const reorderTasksInStatus = withAuth(async (
    user,
    { tenant },
    tasks: { taskId: string, newWbsCode: string }[]
): Promise<void | ProjectTaskActionError> => {
    try {
        const {knex: db} = await createTenantKnex();
        await withTransaction(db, async (trx: Knex.Transaction) => {
            await checkPermission(user, 'project', 'update', trx);
            if (tasks.length > 0) {
                const projectIds = await Promise.all(
                    tasks.map(async (task) => resolveProjectIdForTask(trx, tenant, task.taskId))
                );
                const uniqueProjectIds = Array.from(new Set(projectIds.filter((value): value is string => Boolean(value))));
                await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, uniqueProjectIds, [
                { resource: 'project_tasks', fields: ['wbs_code', 'updated_at'] },
                ]);
            }

            const taskRecords = await tenantScopedTable(trx, 'project_tasks', tenant)
                .whereIn('task_id', tasks.map((t): string => t.taskId))
                .select('task_id', 'phase_id') as Array<{ task_id: string; phase_id: string }>;

            if (taskRecords.length !== tasks.length) {
                throw new Error('Some tasks not found');
            }

            const phaseId = taskRecords[0].phase_id;
            if (!taskRecords.every(t => t.phase_id === phaseId)) {
                throw new Error('All tasks must be in the same phase');
            }

            await Promise.all(tasks.map(({taskId, newWbsCode}): Promise<number> =>
                tenantScopedTable(trx, 'project_tasks', tenant)
                    .where('task_id', taskId)
                    .update({
                        wbs_code: newWbsCode,
                        updated_at: trx.fn.now()
                    })
            ));
        });
    } catch (error) {
        const expected = projectTaskActionErrorFrom(error);
        if (expected) {
            return expected;
        }
        console.error('Error reordering tasks:', error);
        throw error;
    }
});

export const cleanupOrderKeysForStatus = withAuth(async (
    user,
    { tenant },
    phaseId: string,
    statusId: string
): Promise<{ success: boolean; message: string }> => {
    try {
        const {knex: db} = await createTenantKnex();

        const result = await withTransaction(db, async (trx: Knex.Transaction) => {
            await checkPermission(user, 'project', 'update', trx);
            const projectId = await resolveProjectIdForPhase(trx, tenant, phaseId);
            if (!projectId) {
                throw new Error('Project phase not found');
            }
            await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, [projectId], [
                { resource: 'project_tasks', fields: ['order_key', 'updated_at'] },
            ]);

            const wasFixed = await repairTaskOrderKeys(trx, tenant, phaseId, statusId);

            if (wasFixed) {
                return {
                    success: true,
                    message: 'Order keys were regenerated successfully'
                };
            } else {
                return {
                    success: true,
                    message: 'Order keys are already valid, no changes needed'
                };
            }
        });

        return result;
    } catch (error) {
        console.error('Error cleaning up order keys:', error);
        const expected = projectTaskActionErrorFrom(error);
        if (expected) {
            // Reported as a bare string, so withAuth's boundary never sees the
            // payload's messageKey. Localize before flattening.
            const candidate = (await localizeActionError(expected)) as unknown as {
                permissionError?: unknown;
                actionError?: unknown;
            };
            return {
                success: false,
                message: typeof candidate.permissionError === 'string'
                    ? candidate.permissionError
                    : String(candidate.actionError ?? 'Failed to clean up order keys')
            };
        }
        return {
            success: false,
            message: 'Failed to clean up order keys'
        };
    }
});

// Task Type Actions
export const getTaskTypes = withAuth(async (
    user,
    { tenant }
): Promise<ITaskType[] | ProjectTaskActionError> => {
    return withProjectTaskActionErrors(async () => {
        const {knex: db} = await createTenantKnex();
        return await withTransaction(db, async (trx: Knex.Transaction) => {
            await checkPermission(user, 'project', 'read', trx);
            return await TaskTypeModel.getAllTaskTypes(trx, tenant);
        });
    });
});

export const createCustomTaskType = withAuth(async (
    user,
    { tenant },
    data: Omit<ITaskType, 'type_id' | 'tenant' | 'created_at' | 'updated_at'>
): Promise<ITaskType | ProjectTaskActionError> => {
    return withProjectTaskActionErrors(async () => {
        const {knex: db} = await createTenantKnex();
        await checkPermission(user, 'project', 'create', db);

        return await TaskTypeModel.createCustomTaskType(
            db,
            tenant,
            data as Omit<ICustomTaskType, 'type_id' | 'tenant' | 'created_at' | 'updated_at'>
        );
    });
});

// Task Dependency Actions
export const addTaskDependency = withAuth(async (
    user,
    { tenant },
    predecessorTaskId: string,
    successorTaskId: string,
    dependencyType?: DependencyType,
    leadLagDays: number = 0,
    notes?: string
): Promise<IProjectTaskDependency | ProjectTaskActionError> => {
    return withProjectTaskActionErrors(async () => {
        const { knex: db } = await createTenantKnex();

        return await withTransaction(db, async (trx) => {
            const { publishWorkflowEvent } = projectEventsAfterCommit(trx);
            await checkPermission(user, 'project', 'update', trx);
            const [predecessorProjectId, successorProjectId] = await Promise.all([
                resolveProjectIdForTask(trx as Knex.Transaction, tenant, predecessorTaskId),
                resolveProjectIdForTask(trx as Knex.Transaction, tenant, successorTaskId),
            ]);
            if (!predecessorProjectId || !successorProjectId) {
                throw new Error('Project not found for dependency task');
            }
            await assertProjectMutationAllowed(trx as Knex.Transaction, tenant, user as IUserWithRoles, [predecessorProjectId, successorProjectId], [
                { resource: 'project_task_dependencies', fields: ['dependency_id', 'tenant', 'predecessor_task_id', 'successor_task_id', 'dependency_type', 'lead_lag_days', 'notes', 'created_at', 'updated_at'] },
            ]);

        // Handle 'blocked_by' by swapping the tasks and using 'blocks' instead
        let actualPredecessorId = predecessorTaskId;
        let actualSuccessorId = successorTaskId;
        let actualDependencyType = dependencyType;

        if (dependencyType === 'blocked_by') {
            // Swap the tasks: "A blocked_by B" becomes "B blocks A"
            actualPredecessorId = successorTaskId;
            actualSuccessorId = predecessorTaskId;
            actualDependencyType = 'blocks';
        }

        if (!actualDependencyType) {
            const [predecessor, successor] = await Promise.all([
                tenantScopedTable(trx, 'project_tasks', tenant)
                    .where('task_id', actualPredecessorId)
                    .first(),
                tenantScopedTable(trx, 'project_tasks', tenant)
                    .where('task_id', actualSuccessorId)
                    .first()
            ]);

            if (!predecessor || !successor) {
                throw new Error('One or both tasks not found');
            }

            actualDependencyType = TaskDependencyModel.suggestDependencyType(
                predecessor.task_type_key || 'task',
                successor.task_type_key || 'task'
            );
        }

        const dependency = await TaskDependencyModel.addDependency(
            trx,
            tenant,
            actualPredecessorId,
            actualSuccessorId,
            actualDependencyType,
            leadLagDays,
            notes
        );

        const blockRelation = resolveTaskBlockRelation({
            dependencyType: actualDependencyType,
            predecessorTaskId: actualPredecessorId,
            successorTaskId: actualSuccessorId,
        });

        if (blockRelation) {
            const blockedTask = await ProjectTaskModel.getTaskById(trx, tenant, blockRelation.blockedTaskId);
            if (blockedTask) {
                const phase = await ProjectModel.getPhaseById(trx, tenant, blockedTask.phase_id);
                if (phase) {
                    const occurredAt = dependency.created_at instanceof Date ? dependency.created_at : new Date();
                    const ctx = {
                        tenantId: tenant,
                        occurredAt,
                        actor: { actorType: 'USER' as const, actorUserId: user.user_id },
                    };

                    await publishWorkflowEvent({
                        eventType: 'PROJECT_TASK_DEPENDENCY_BLOCKED',
                        ctx,
                        payload: buildProjectTaskDependencyBlockedPayload({
                            projectId: phase.project_id,
                            taskId: blockRelation.blockedTaskId,
                            blockedByTaskId: blockRelation.blockedByTaskId,
                            blockedAt: occurredAt,
                        }),
                    });
                }
            }
        }

            return dependency;
        });
    });
});

export const getTaskDependencies = withAuth(async (
    user,
    { tenant },
    taskId: string
): Promise<{
    predecessors: IProjectTaskDependency[],
    successors: IProjectTaskDependency[]
} | ProjectTaskActionError> => {
    return withProjectTaskActionErrors(async () => {
        const {knex: db} = await createTenantKnex();
        return withTransaction(db, async (trx: Knex.Transaction) => {
            await checkPermission(user, 'project', 'read', trx);
            const projectId = await resolveProjectIdForTask(trx, tenant, taskId);
            if (!projectId) {
                throw new Error('Project not found for task');
            }
            const readDecision = await assertProjectReadAllowedById(trx, tenant, user as IUserWithRoles, projectId);
            if (projectTaskRelatedReadMask(readDecision.redactedFields).dependenciesHidden) {
                return { predecessors: [], successors: [] };
            }
            const [authorizedTask] = await loadAuthorizedProjectTasks(
                trx, tenant, projectId, readDecision.redactedFields, [taskId],
            );
            if (!authorizedTask) return { predecessors: [], successors: [] };

            const dependencies = await TaskDependencyModel.getTaskDependencies(trx, tenant, taskId);
            const [predecessors, successors] = await Promise.all([
                projectAuthorizedTaskDependencies(trx, tenant, user as IUserWithRoles, dependencies.predecessors),
                projectAuthorizedTaskDependencies(trx, tenant, user as IUserWithRoles, dependencies.successors),
            ]);
            return { predecessors, successors };
        });
    });
});

export const removeTaskDependency = withAuth(async (
    user,
    { tenant },
    dependencyId: string
): Promise<void | ProjectTaskActionError> => {
    return withProjectTaskActionErrors(async () => {
        const {knex: db} = await createTenantKnex();

        await withTransaction(db, async (trx) => {
            const { publishWorkflowEvent } = projectEventsAfterCommit(trx);
            await checkPermission(user, 'project', 'update', trx);

        const dependency = await tenantScopedTable(trx, 'project_task_dependencies', tenant)
            .where('dependency_id', dependencyId)
            .first();

        if (!dependency) {
            throw new Error('Dependency not found');
        }
        const [predecessorProjectId, successorProjectId] = await Promise.all([
            resolveProjectIdForTask(trx as Knex.Transaction, tenant, dependency.predecessor_task_id),
            resolveProjectIdForTask(trx as Knex.Transaction, tenant, dependency.successor_task_id),
        ]);
        if (!predecessorProjectId || !successorProjectId) {
            throw new Error('Project not found for dependency task');
        }
        await assertProjectMutationAllowed(trx as Knex.Transaction, tenant, user as IUserWithRoles, [predecessorProjectId, successorProjectId], [
                { resource: 'project_task_dependencies', fields: ['dependency_id', 'tenant', 'predecessor_task_id', 'successor_task_id', 'dependency_type', 'lead_lag_days', 'notes', 'created_at', 'updated_at'] },
        ]);

        await TaskDependencyModel.removeDependency(trx, tenant, dependencyId);

        const blockRelation = resolveTaskBlockRelation({
            dependencyType: dependency.dependency_type,
            predecessorTaskId: dependency.predecessor_task_id,
            successorTaskId: dependency.successor_task_id,
        });

        if (!blockRelation) return;

        const blockedTask = await ProjectTaskModel.getTaskById(trx, tenant, blockRelation.blockedTaskId);
        if (!blockedTask) return;

        const phase = await ProjectModel.getPhaseById(trx, tenant, blockedTask.phase_id);
        if (!phase) return;

        const occurredAt = new Date();
        const ctx = {
            tenantId: tenant,
            occurredAt,
            actor: { actorType: 'USER' as const, actorUserId: user.user_id },
        };

            await publishWorkflowEvent({
                eventType: 'PROJECT_TASK_DEPENDENCY_UNBLOCKED',
                ctx,
                payload: buildProjectTaskDependencyUnblockedPayload({
                    projectId: phase.project_id,
                    taskId: blockRelation.blockedTaskId,
                    unblockedByTaskId: blockRelation.blockedByTaskId,
                    unblockedAt: occurredAt,
                }),
            });
        });
    });
});

export const updateTaskDependency = withAuth(async (
    user,
    { tenant },
    dependencyId: string,
    data: Partial<Pick<IProjectTaskDependency, 'lead_lag_days' | 'notes'>>
): Promise<IProjectTaskDependency | ProjectTaskActionError> => {
    return withProjectTaskActionErrors(async () => {
        const validatedData = validateData(updateTaskDependencySchema, data);
        const {knex: db} = await createTenantKnex();
        return withTransaction(db, async (trx: Knex.Transaction) => {
            await checkPermission(user, 'project', 'update', trx);
            const dependency = await tenantScopedTable(trx, 'project_task_dependencies', tenant)
                .where('dependency_id', dependencyId)
                .first();

            if (!dependency) {
                throw new Error('Dependency not found');
            }

            const [predecessorProjectId, successorProjectId] = await Promise.all([
                resolveProjectIdForTask(trx, tenant, dependency.predecessor_task_id),
                resolveProjectIdForTask(trx, tenant, dependency.successor_task_id),
            ]);
            if (!predecessorProjectId || !successorProjectId) {
                throw new Error('Project not found for dependency task');
            }
            await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, [predecessorProjectId, successorProjectId], [
                { resource: 'project_task_dependencies', fields: ['lead_lag_days', 'notes', 'updated_at'] },
            ]);

            return TaskDependencyModel.updateDependency(trx, tenant, dependencyId, validatedData);
        });
    });
});

export const getTaskById = withAuth(async (
    user,
    { tenant },
    taskId: string
): Promise<IProjectTask | null | ProjectTaskActionError> => {
    try {
        const {knex: db} = await createTenantKnex();
        return await withTransaction(db, async (trx: Knex.Transaction) => {
            await checkPermission(user, 'project', 'read', trx);
            const projectId = await resolveProjectIdForTask(trx, tenant, taskId);
            if (!projectId) {
                throw new Error('Project not found for task');
            }
            const readDecision = await assertProjectReadAllowedById(trx, tenant, user as IUserWithRoles, projectId);

            const [task] = await loadAuthorizedProjectTasks(trx, tenant, projectId, readDecision.redactedFields, [taskId]);
            return task ?? null;
        });
    } catch (error) {
        const expected = projectTaskActionErrorFrom(error);
        if (expected) {
            return expected;
        }
        console.error('Error fetching task by ID:', error);
        throw error;
    }
});

export const getAllProjectTasksForListView = withAuth(async (
    user,
    { tenant },
    projectId: string
): Promise<{
    phases: IProjectPhase[];
    tasks: IProjectTask[];
    statuses: ProjectStatus[];
    ticketLinks: Record<string, IProjectTicketLinkWithDetails[]>;
    taskResources: Record<string, any[]>;
    checklistItems: Record<string, ITaskChecklistItem[]>;
    taskTags: Record<string, ITag[]>;
    taskDependencies: Record<string, { predecessors: IProjectTaskDependency[]; successors: IProjectTaskDependency[] }>;
} | ProjectTaskActionError> => {
    return withProjectTaskActionErrors(async () => {
        const { knex: db } = await createTenantKnex();

        return await withTransaction(db, async (trx: Knex.Transaction) => {
            await checkPermission(user, 'project', 'read', trx);
            const readDecision = await assertProjectReadAllowedById(trx, tenant, user as IUserWithRoles, projectId);
            const relatedRead = projectTaskRelatedReadMask(readDecision.redactedFields);

        // 1. Get all phases for this project
        const phases = await loadAuthorizedProjectPhases(trx, tenant, projectId, readDecision.redactedFields, 'order_key');

        const phaseIds = phases.map((p: { phase_id: string }) => p.phase_id);

        // 2. Get all tasks across all phases (base fields)
        const tasks = phaseIds.length > 0
            ? await loadAuthorizedProjectTasks(trx, tenant, projectId, readDecision.redactedFields)
            : [];

        const taskIds = tasks.map((t: { task_id: string }) => t.task_id);

        // 3. Get statuses using getProjectTaskStatuses (NOT getProjectStatuses)
        const { getProjectTaskStatuses } = await import('./projectActions');
        const statuses = await getProjectTaskStatuses(projectId);

        // 4. Parallel fetch related data (including dependencies)
        const [ticketLinksArray, taskResourcesArray, checklistItemsArray, tagsArray, predecessorDeps, successorDeps] = await Promise.all([
            taskIds.length > 0 && !relatedRead.ticketLinksHidden
                ? ProjectTaskModel.getTaskTicketLinksForTasks(trx, tenant, taskIds)
                : [],
            taskIds.length > 0 && !relatedRead.resourcesHidden
                ? ProjectTaskModel.getTaskResourcesForTasks(trx, tenant, taskIds)
                : [],
            taskIds.length > 0 && !relatedRead.checklistHidden
                ? tenantScopedTable(trx, 'task_checklist_items', tenant)
                    .whereIn('task_id', taskIds)
                    .orderBy('order_number')
                : [],
            taskIds.length > 0 && !relatedRead.tagsHidden
                ? findTagsByEntityIds(taskIds, 'project_task').catch(() => [])
                : [],
            // Fetch dependencies where task is the successor (predecessors of task)
            taskIds.length > 0 && !relatedRead.dependenciesHidden
                ? projectTaskDependencyTaskQuery(trx, tenant)
                    .whereIn('ptd.successor_task_id', taskIds)
                    .select('ptd.*')
                : [],
            // Fetch dependencies where task is the predecessor (successors of task)
            taskIds.length > 0 && !relatedRead.dependenciesHidden
                ? projectTaskDependencyTaskQuery(trx, tenant)
                    .whereIn('ptd.predecessor_task_id', taskIds)
                    .select('ptd.*')
                : []
        ]);
        const safeTagsArray = isTagActionError(tagsArray) ? [] : tagsArray;
        if (isTagActionError(tagsArray)) {
            console.warn('[getProjectTasksWithDetails] Failed to load task tags:', tagsArray);
        }


        const allowedTicketIds = await filterAuthorizedTicketIds(
            trx,
            tenant,
            user as IUserWithRoles,
            ticketLinksArray.map((link) => link.ticket_id)
        );
        const authorizedTicketLinksArray = ticketLinksArray.map((link) =>
            applyTicketLinkRestriction(link, allowedTicketIds)
        );

        // 5. Convert arrays to maps keyed by task_id
        const ticketLinks: Record<string, IProjectTicketLinkWithDetails[]> = {};
        const taskResources: Record<string, any[]> = {};
        const checklistItems: Record<string, ITaskChecklistItem[]> = {};
        const taskTags: Record<string, ITag[]> = {};
        const taskDependencies: Record<string, { predecessors: IProjectTaskDependency[]; successors: IProjectTaskDependency[] }> = {};

        for (const link of authorizedTicketLinksArray) {
            if (link.task_id) {
                (ticketLinks[link.task_id] ??= []).push(link);
            }
        }
        for (const resource of taskResourcesArray) {
            if (resource.task_id) {
                (taskResources[resource.task_id] ??= []).push(resource);
            }
        }
        for (const item of checklistItemsArray) {
            (checklistItems[item.task_id] ??= []).push(item);
        }
        // Tags: findTagsByEntityIds returns ITag[] with tagged_id field
        for (const tag of safeTagsArray) {
            if (tag.tagged_id) {
                (taskTags[tag.tagged_id] ??= []).push(tag);
            }
        }

        // Process dependencies - group by task_id
        for (const dep of predecessorDeps) {
            const taskId = dep.successor_task_id;
            if (!taskDependencies[taskId]) {
                taskDependencies[taskId] = { predecessors: [], successors: [] };
            }
            taskDependencies[taskId].predecessors.push(dep as IProjectTaskDependency);
        }
        for (const dep of successorDeps) {
            const taskId = dep.predecessor_task_id;
            if (!taskDependencies[taskId]) {
                taskDependencies[taskId] = { predecessors: [], successors: [] };
            }
            taskDependencies[taskId].successors.push(dep as IProjectTaskDependency);
        }

            return {
                phases,
                statuses, ticketLinks, taskResources, checklistItems, taskTags,
                tasks,
                taskDependencies: await projectAuthorizedTaskDependencyMap(trx, tenant, user as IUserWithRoles, taskDependencies),
            };
        });
    });
});

/**
 * Get task counts per phase for a project (lightweight query for kanban sidebar)
 */
export const getPhaseTaskCounts = withAuth(async (
    user,
    { tenant },
    projectId: string
): Promise<Record<string, number> | ProjectTaskActionError> => {
    return withProjectTaskActionErrors(async () => {
        const { knex: db } = await createTenantKnex();
        return await withTransaction(db, async (trx: Knex.Transaction) => {
            await checkPermission(user, 'project', 'read', trx);
            await assertProjectReadAllowed(trx, tenant, user as IUserWithRoles, projectId);

        const countsQuery = tenantScopedTable(trx, 'project_tasks as pt', tenant);
        tenantDb(trx, tenant).tenantJoin(countsQuery, 'project_phases as pp', 'pt.phase_id', 'pp.phase_id');
        const counts = await countsQuery
            .where('pp.project_id', projectId)
            .groupBy('pt.phase_id')
            .select('pt.phase_id')
            .count('pt.task_id as count');

        const result: Record<string, number> = {};
        for (const row of counts) {
            result[row.phase_id] = Number(row.count);
        }
            return result;
        });
    });
});

/**
 * The service a time entry for this task should prefill, resolved task → phase
 * → project, plus which level it came from. Returns nulls when no level sets a
 * default.
 */
export const getEffectiveTaskService = withAuth(async (
    user,
    { tenant },
    taskId: string
): Promise<EffectiveTaskService | ProjectTaskActionError> => {
    return withProjectTaskActionErrors(async () => {
        const { knex: db } = await createTenantKnex();
        return await withTransaction(db, async (trx: Knex.Transaction) => {
            await checkPermission(user, 'project', 'read', trx);
            const projectId = await resolveProjectIdForTask(trx, tenant, taskId);
            if (!projectId) {
                throw new Error('Project not found for task');
            }
            await assertProjectReadAllowed(trx, tenant, user as IUserWithRoles, projectId);
            await assertProjectReadAllowedById(trx, tenant, user as IUserWithRoles, projectId);
            // The effective service is catalog data (name, billing method): closed to a seat technician.
            await assertResourceOperationOpen(trx, { tenant, user, resourceType: 'project', operation: 'service_catalog' }, 'projects');

            const scoped = tenantDb(trx, tenant);
            const query = tenantScopedTable(trx, 'project_tasks as pt', tenant);
            scoped.tenantJoin(query, 'project_phases as pp', 'pt.phase_id', 'pp.phase_id');
            scoped.tenantJoin(query, 'projects as p', 'pp.project_id', 'p.project_id');
            // One catalog join per level so the name matches the id the COALESCE picked.
            scoped.tenantJoin(query, 'service_catalog as task_service', 'pt.service_id', 'task_service.service_id', { type: 'left' });
            scoped.tenantJoin(query, 'service_catalog as phase_service', 'pp.service_id', 'phase_service.service_id', { type: 'left' });
            scoped.tenantJoin(query, 'service_catalog as project_service', 'p.service_id', 'project_service.service_id', { type: 'left' });

            const row = await query
                .where({ 'pt.task_id': taskId })
                .first<Record<string, string | null>>(
                    'pt.service_id as task_service_id',
                    'pp.service_id as phase_service_id',
                    'p.service_id as project_service_id',
                    'task_service.service_name as task_service_name',
                    'phase_service.service_name as phase_service_name',
                    'project_service.service_name as project_service_name',
                    'task_service.billing_method as task_billing_method',
                    'phase_service.billing_method as phase_billing_method',
                    'project_service.billing_method as project_billing_method'
                );

            const ids = {
                task: row?.task_service_id ?? null,
                phase: row?.phase_service_id ?? null,
                project: row?.project_service_id ?? null,
            };
            const names: Record<ProjectServiceSource, string | null> = {
                task: row?.task_service_name ?? null,
                phase: row?.phase_service_name ?? null,
                project: row?.project_service_name ?? null,
            };
            const billingMethods: Record<ProjectServiceSource, string | null> = {
                task: row?.task_billing_method ?? null,
                phase: row?.phase_billing_method ?? null,
                project: row?.project_billing_method ?? null,
            };

            const source = resolveEffectiveServiceSource(ids);
            // The phase → project fallback on its own, so the task form can name
            // what an empty task-level service will resolve to.
            const inheritedSource = resolveEffectiveServiceSource({ phase: ids.phase, project: ids.project });

            return {
                serviceId: source ? ids[source] : null,
                serviceName: source ? names[source] : null,
                billingMethod: source ? billingMethods[source] : null,
                source,
                inherited: {
                    serviceId: inheritedSource ? ids[inheritedSource] : null,
                    serviceName: inheritedSource ? names[inheritedSource] : null,
                    billingMethod: inheritedSource ? billingMethods[inheritedSource] : null,
                    source: inheritedSource as 'phase' | 'project' | null,
                },
            };
        });
    });
});

// Lightweight fetch of all project tasks with auxiliary data (no phases/statuses — use props)
// Replaces both getPhaseTaskCounts and getAllProjectTasksForListView
export const getProjectTaskData = withAuth(async (
    user,
    { tenant },
    projectId: string
): Promise<{
    tasks: IProjectTask[];
    taskResources: Record<string, any[]>;
    taskTags: Record<string, ITag[]>;
    checklistItems: Record<string, ITaskChecklistItem[]>;
    taskDependencies: Record<string, { predecessors: IProjectTaskDependency[]; successors: IProjectTaskDependency[] }>;
} | ProjectTaskActionError> => {
    return withProjectTaskActionErrors(async () => {
        const { knex: db } = await createTenantKnex();

        return await withTransaction(db, async (trx: Knex.Transaction) => {
            await checkPermission(user, 'project', 'read', trx);
            const projectReadDecision = await assertProjectReadAllowedById(trx, tenant, user as IUserWithRoles, projectId);
            const relatedRead = projectTaskRelatedReadMask(projectReadDecision.redactedFields);

        // 1. Get all tasks across all phases for this project
        const phases = await tenantScopedTable(trx, 'project_phases', tenant)
            .where('project_id', projectId)
            .select('phase_id');
        const phaseIds = phases.map((p: { phase_id: string }) => p.phase_id);

        const tasks: IProjectTask[] = phaseIds.length > 0
            ? await loadAuthorizedProjectTasks(trx, tenant, projectId, projectReadDecision.redactedFields)
            : [];

        const taskIds = tasks.map(t => t.task_id);

        // 2. Parallel fetch auxiliary data
        const [taskResourcesArray, checklistItemsArray, tagsArray, predecessorDeps, successorDeps] = await Promise.all([
            taskIds.length > 0 && !relatedRead.resourcesHidden
                ? ProjectTaskModel.getTaskResourcesForTasks(trx, tenant, taskIds)
                : [],
            taskIds.length > 0 && !relatedRead.checklistHidden
                ? tenantScopedTable(trx, 'task_checklist_items', tenant)
                    .whereIn('task_id', taskIds)
                    .orderBy('order_number')
                : [],
            taskIds.length > 0 && !relatedRead.tagsHidden
                ? findTagsByEntityIds(taskIds, 'project_task').catch(() => [])
                : [],
            taskIds.length > 0 && !relatedRead.dependenciesHidden
                ? projectTaskDependencyTaskQuery(trx, tenant)
                    .whereIn('ptd.successor_task_id', taskIds)
                    .select('ptd.*')
                : [],
            taskIds.length > 0 && !relatedRead.dependenciesHidden
                ? projectTaskDependencyTaskQuery(trx, tenant)
                    .whereIn('ptd.predecessor_task_id', taskIds)
                    .select('ptd.*')
                : []
        ]);
        const safeTagsArray = isTagActionError(tagsArray) ? [] : tagsArray;
        if (isTagActionError(tagsArray)) {
            console.warn('[getProjectTasksByIds] Failed to load task tags:', tagsArray);
        }


        // 3. Convert arrays to maps keyed by task_id
        const taskResources: Record<string, any[]> = {};
        const checklistItems: Record<string, ITaskChecklistItem[]> = {};
        const taskTags: Record<string, ITag[]> = {};
        const taskDependencies: Record<string, { predecessors: IProjectTaskDependency[]; successors: IProjectTaskDependency[] }> = {};

        for (const resource of taskResourcesArray) {
            if (resource.task_id) {
                (taskResources[resource.task_id] ??= []).push(resource);
            }
        }
        for (const item of checklistItemsArray) {
            (checklistItems[item.task_id] ??= []).push(item);
        }
        for (const tag of safeTagsArray) {
            if (tag.tagged_id) {
                (taskTags[tag.tagged_id] ??= []).push(tag);
            }
        }

        for (const dep of predecessorDeps) {
            const taskId = dep.successor_task_id;
            if (!taskDependencies[taskId]) {
                taskDependencies[taskId] = { predecessors: [], successors: [] };
            }
            taskDependencies[taskId].predecessors.push(dep as IProjectTaskDependency);
        }
        for (const dep of successorDeps) {
            const taskId = dep.predecessor_task_id;
            if (!taskDependencies[taskId]) {
                taskDependencies[taskId] = { predecessors: [], successors: [] };
            }
            taskDependencies[taskId].successors.push(dep as IProjectTaskDependency);
        }

            return {
                tasks,
                taskResources,
                taskTags,
                checklistItems,
                taskDependencies: await projectAuthorizedTaskDependencyMap(trx, tenant, user as IUserWithRoles, taskDependencies),
            };
        });
    });
});

export const bulkAddTagsToTasks = withAuth(async (
  user,
  { tenant },
  taskIds: string[],
  tagTexts: string[],
): Promise<{
  updatedIds: string[];
  failed: Array<{ taskId: string; message: string }>;
}> => {
  const uniqueIds = Array.from(new Set(taskIds.filter((id) => !!id)));
  // Dedupe case-insensitively (keeping first-seen casing) so it matches the
  // lower-cased existing-tag and applied-tag comparisons used downstream.
  const normalizedTextByLower = new Map<string, string>();
  for (const raw of tagTexts) {
    const text = raw.trim();
    if (!text) continue;
    const lower = text.toLowerCase();
    if (!normalizedTextByLower.has(lower)) normalizedTextByLower.set(lower, text);
  }
  const normalizedTexts = Array.from(normalizedTextByLower.values());

  const updatedIds: string[] = [];
  const failed: Array<{ taskId: string; message: string }> = [];

  if (uniqueIds.length === 0 || normalizedTexts.length === 0) {
    return { updatedIds, failed };
  }

  const { knex } = await createTenantKnex();
  if (!(await hasPermission(user, 'project', 'update', knex))) {
    return {
      updatedIds: [],
      failed: uniqueIds.map((taskId) => ({
        taskId,
        message: 'Permission denied: Cannot update project tasks',
      })),
    };
  }

  // Filter to task IDs that actually exist in this tenant. tag_mappings.tagged_id
  // has no FK to project_tasks, so without this we'd silently insert orphan
  // mappings for any UUID a project:update holder submits.
  const existingTaskRows = await tenantScopedTable(knex, 'project_tasks', tenant)
    .whereIn('task_id', uniqueIds)
    .select<Array<{ task_id: string }>>('task_id');
  const knownTaskIds = new Set<string>(existingTaskRows.map((row) => row.task_id));
  const validIds: string[] = [];
  for (const id of uniqueIds) {
    if (knownTaskIds.has(id)) {
      validIds.push(id);
    } else {
      failed.push({ taskId: id, message: 'Task not found' });
    }
  }

  if (validIds.length === 0) {
    return { updatedIds, failed };
  }

  // Load each task's current tags once (batched) for before/after snapshots
  // and dedupe — bulkApplyTagsToEntities resolves definitions and applies the
  // mappings in one pass rather than per task.
  const existingByTask = new Map<string, string[]>();
  try {
    const existing = await findTagsByEntityIds(validIds, 'project_task');
    if (isTagActionError(existing)) {
      console.warn('[bulkAddTagsToTasks] Failed to load existing tags for dedupe:', existing);
    } else {
      for (const tag of existing) {
        const texts = existingByTask.get(tag.tagged_id) ?? [];
        texts.push(tag.tag_text);
        existingByTask.set(tag.tagged_id, texts);
      }
    }
  } catch (error) {
    console.warn('[bulkAddTagsToTasks] Failed to load existing tags for dedupe:', error);
  }

  const unauthorizedIds = new Set<string>();
  let appliedByEntity: Record<string, string[]> = {};
  try {
    const result = await withTransaction(knex, async (trx: Knex.Transaction) => {
      // The global project:update grant above isn't enough: a client can submit
      // task IDs from projects the caller can't read. Authorize each task's
      // project (resolved once per distinct project, not per task) the same way
      // every other task mutation here does, and drop tasks that fail.
      const taskProjectQuery = tenantScopedTable(trx, 'project_tasks as pt', tenant);
      tenantDb(trx, tenant).tenantJoin(taskProjectQuery, 'project_phases as pp', 'pt.phase_id', 'pp.phase_id');
      const taskProjectRows = await taskProjectQuery
        .whereIn('pt.task_id', validIds)
        .select<Array<{ task_id: string; project_id: string }>>('pt.task_id', 'pp.project_id');
      const projectIdByTask = new Map(taskProjectRows.map((row) => [row.task_id, row.project_id]));

      const authorizeProjectMutation = await createProjectMutationAuthorizer(trx, tenant, user as IUserWithRoles, 'update');
      const projectAllowed = new Map<string, boolean>();
      const isProjectAllowed = async (projectId: string): Promise<boolean> => {
        const cached = projectAllowed.get(projectId);
        if (cached !== undefined) return cached;
        const project = await ProjectModel.getById(trx, tenant, projectId);
        const allowed = !!project && (await authorizeProjectMutation(project));
        projectAllowed.set(projectId, allowed);
        return allowed;
      };
      const authorizedIds: string[] = [];
      for (const taskId of validIds) {
        const projectId = projectIdByTask.get(taskId);
        if (!projectId) {
          unauthorizedIds.add(taskId);
          continue;
        }
        try {
          await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, [projectId], [
            { resource: 'project_tasks', fields: ['tags'] },
          ]);
          authorizedIds.push(taskId);
        } catch {
          unauthorizedIds.add(taskId);
        }
      }

      if (authorizedIds.length === 0) {
        return { appliedByEntity: {} as Record<string, string[]> };
      }

      const applications = authorizedIds.map((taskId) => ({
        entityId: taskId,
        existingTexts: existingByTask.get(taskId) ?? [],
        newTexts: normalizedTexts,
      }));
      return bulkApplyTagsToEntities(trx, tenant, 'project_task', applications);
    });
    appliedByEntity = result.appliedByEntity;
  } catch (error: unknown) {
    console.error('Failed to add tags to project tasks:', error);
    const message = 'Failed to add tags to tasks. Please refresh and try again.';
    // The whole batch shares one transaction, so a throw fails every valid task;
    // keep the not-found entries already collected above.
    return {
      updatedIds: [],
      failed: [...failed, ...validIds.map((taskId) => ({ taskId, message }))],
    };
  }

  for (const taskId of validIds) {
    if (unauthorizedIds.has(taskId)) {
      failed.push({ taskId, message: 'Permission denied: Cannot update project tasks' });
      continue;
    }
    const existingLower = new Set((existingByTask.get(taskId) ?? []).map((t) => t.toLowerCase()));
    const requestedNew = normalizedTexts.filter((t) => !existingLower.has(t.toLowerCase()));
    const appliedLower = new Set((appliedByEntity[taskId] ?? []).map((t) => t.toLowerCase()));
    // A tag is "dropped" only when it needed creating but the user lacks
    // tag:create. Tasks already carrying every requested tag count as updated.
    const dropped = requestedNew.filter((t) => !appliedLower.has(t.toLowerCase()));
    if (dropped.length > 0) {
      failed.push({
        taskId,
        message: `Could not add tag(s): ${dropped.join(', ')}`,
      });
    } else {
      updatedIds.push(taskId);
    }
  }

  if (updatedIds.length > 0) {
    revalidatePath('/msp/projects');
  }

  return { updatedIds, failed };
});
