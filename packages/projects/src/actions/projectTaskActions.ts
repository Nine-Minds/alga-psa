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
import { getScopedProjectStatusMappings, ProjectStatusMappingDetails } from '../lib/projectStatusMappingUtils';
import {
    createTaskInputSchema,
    updateTaskSchema,
    createChecklistItemSchema,
    saveChecklistItemSchema,
    updateChecklistItemSchema,
    updateTaskDependencySchema,
} from '../schemas/project.schemas';
import { OrderingService } from '../lib/orderingUtils';
import {
    addProjectTaskChecklistItems,
    assignProjectTask,
    createProjectTask,
    deleteProjectTaskChecklistItem,
    deleteProjectTasks,
    moveProjectTaskStatus,
    moveProjectTaskToPhase,
    reorderProjectTask,
    reorderProjectTasksByWbs,
    saveProjectTaskChecklist,
    updateProjectTaskChecklistItem,
    type NewProjectTask,
    type ProjectTaskActor,
} from '@alga-psa/shared/lib/projects/projectTaskWriteCore';
import { applyTicketLinkRestriction } from '../lib/taskTicketMapping';
import { repairTaskOrderKeys } from '../services/projectOrderingService';
import {
  buildProjectTaskDependencyBlockedPayload,
  buildProjectTaskDependencyUnblockedPayload,
  buildProjectTaskAdditionalAgentAssignedPayload,
} from '@alga-psa/workflow-streams';
import { decideProjectResponseProjection, assertProjectActionAllowed, assertProjectReadAllowed, createProjectReadAuthorizer } from '../lib/projectReadAuthorization';
import { isRecordFieldHidden, projectReadableRecord } from '@alga-psa/authorization/recordProjection';
import { projectTaskRelationByTask, projectTaskRelationRows } from '../lib/projectTaskRelationProjection';
import type { ProjectTaskRelation } from '@alga-psa/authorization/projectTaskRelationVisibility';
import { projectFamilyRow, projectFamilyRows } from '../lib/projectFamilyProjection';
import { assertProjectChildFieldsWritable, isProjectChildFieldRedacted, isProjectFieldRedacted, isProjectTaskRelationNamed, isProjectTaskRelationReadable, isWholeProjectRedacted } from '../lib/projectReadProjection';
import { isProjectAccessDenial } from '../lib/projectAccessDenial';
import { lockTaskInPhase, lockTaskOwners, lockTaskPhases, sortedIds } from '../lib/projectLocks';
import { projectChecklistItems, projectChecklistItemsByTask } from '../lib/projectChecklistProjection';
import { assertGovernedTaskFieldsWritable, assertTaskAssigneesInActorProjection, assertTaskWritePermission } from '../lib/projectTaskWriteAuthorization';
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
    'Checklist item not found',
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
    'Ticket links changed while resolving deletion',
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
    tenant: string,
    taskColumn: 'predecessor_task_id' | 'successor_task_id'
): Knex.QueryBuilder {
    const query = tenantScopedTable(trx, 'project_task_dependencies as ptd', tenant);
    const db = tenantDb(trx, tenant);
    db.tenantJoin(query, 'project_tasks as pt', `ptd.${taskColumn}`, 'pt.task_id', { type: 'left' });
    db.tenantJoin(query, 'project_phases as dep_phase', 'pt.phase_id', 'dep_phase.phase_id', { type: 'left' });
    return query;
}

async function projectDependencyEndpointsForDisplay<T extends Record<string, any>>(
    trx: Knex.Transaction,
    tenant: string,
    user: IUserWithRoles,
    rows: T[],
    endpoint: 'predecessor' | 'successor',
    nameField: string,
    wbsField: string,
    nearRedactions: readonly string[],
): Promise<T[]> {
    const authorizeProjectRead = await createProjectReadAuthorizer(trx, tenant, user);
    const decisions = new Map<string, Awaited<ReturnType<typeof authorizeProjectRead>>>();
    const visible: T[] = [];
    for (const row of rows) {
        const taskId = row[`${endpoint}_task_id`];
        const projectId = typeof taskId === 'string' ? await resolveProjectIdForTask(trx, tenant, taskId) : null;
        if (!projectId) continue;
        let decision = decisions.get(projectId);
        if (!decision) {
            const project = await ProjectModel.getById(trx, tenant, projectId);
            decision = project ? await authorizeProjectRead(project) : { allowed: false, redactedFields: [], governed: false };
            decisions.set(projectId, decision);
        }
        if (!decision.allowed || isWholeProjectRedacted(decision.redactedFields ?? [])) continue;
        const redactedFields = decision.redactedFields ?? [];
        const hidesTaskField = (field: string) =>
            isRecordFieldHidden('task', field, redactedFields)
            || isProjectChildFieldRedacted(redactedFields, 'project_tasks', field);
        const hideName = hidesTaskField('task_name');
        const hideWbs = hidesTaskField('wbs_code');
        const hideTaskType = hidesTaskField('task_type_key');
        const nestedField = `${endpoint}_task`;
        const nested = row[nestedField];
        const masked = {
            ...row,
            [nameField]: hideName ? '' : row[nameField],
            [wbsField]: hideWbs ? '' : row[wbsField],
            [`${endpoint}_task_type_key`]: hideTaskType ? '' : row[`${endpoint}_task_type_key`],
            ...(nested && typeof nested === 'object' ? {
                [nestedField]: {
                    ...nested,
                    task_name: hideName ? '' : nested.task_name,
                    wbs_code: hideWbs ? '' : nested.wbs_code,
                    task_type_key: hideTaskType ? '' : nested.task_type_key,
                },
            } : {}),
        };
        // The edge belongs to both projects, so either one's rules hide its own fields, as for writes. What the far
        // project hides of its task is the masking above, which keeps the edge.
        const farEdgeRules = redactedFields.filter((rule) => isProjectTaskRelationNamed(rule, 'project_task_dependencies')
            || (rule !== 'task_id' && !/(^|\.)(project_)?tasks?(\.|$)/.test(rule)));
        visible.push(...projectTaskRelationRows(
            [masked],
            [...new Set([...nearRedactions, ...farEdgeRules])],
            'project_task_dependencies',
        ) as T[]);
    }
    return visible;
}

/** Whoever is acting, as the task events name them. */
function taskActor(user: IUser): NonNullable<ProjectTaskActor> {
  return { userId: user.user_id, name: [user.first_name, user.last_name].filter(Boolean).join(' ') || undefined };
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
        // The checklist guard refuses a hidden relation whatever is named, so ask only when items are written.
        ...(checklistFields.length > 0 ? [{ resource: 'task_checklist_items' as const, fields: checklistFields }] : []),
    ]);
}

type ProjectMutationResource = 'project_tasks' | 'task_checklist_items' | 'project_ticket_links' | 'task_resources' | 'project_status_mappings' | 'project_task_dependencies' | 'tag_mappings';

/** `cascade` marks relation rows that only follow their task being moved or deleted. */
type ProjectMutationWrite = { resource: ProjectMutationResource; fields: readonly string[]; cascade?: boolean };

/**
 * Resolve and enforce effective update access for every project owning persisted child writes.
 * Returns everything those decisions hide, for projecting what the write answers with.
 */
async function assertProjectMutationAllowed(
    trx: Knex.Transaction,
    tenant: string,
    user: IUserWithRoles,
    projectRef: string | readonly string[],
    actionOrWrites: 'update' | 'delete' | readonly ProjectMutationWrite[] = 'update',
): Promise<string[]> {
    const projectIds = Array.isArray(projectRef) ? projectRef : [projectRef as string];
    const uniqueProjectIds = [...new Set(projectIds.map(id => id.toLowerCase()))].sort();
    const action = typeof actionOrWrites === 'string' ? actionOrWrites : 'update';
    const writes: readonly ProjectMutationWrite[] = Array.isArray(actionOrWrites) ? actionOrWrites : [];
    const hidden = new Set<string>();
    for (const projectId of uniqueProjectIds) {
        const { redactedFields } = await assertProjectActionAllowed(trx, tenant, user, projectId, action);
        for (const write of writes) {
            assertProjectChildFieldsWritable(redactedFields, write.resource, write.fields, write);
        }
        redactedFields.forEach((field) => hidden.add(field));
    }
    return [...hidden];
}

/**
 * A written task as the caller may read it. Gates nothing and never throws for what is hidden, so a permitted
 * write is not rolled back: a task whose identity is hidden answers with no fields.
 */
function projectTaskWriteResponse(task: IProjectTask, redactedFields: readonly string[]): IProjectTask {
    if (redactedFields.length === 0) return task;
    return (projectReadableRecord('task', task, redactedFields) ?? {}) as IProjectTask;
}

/** A written relation row as the caller may read it; one whose identity is hidden answers with no fields. */
function writtenRelationRow<T extends object>(row: T, redactedFields: readonly string[], relation: ProjectTaskRelation): T {
    return projectTaskRelationRows([row], redactedFields, relation)[0] ?? ({} as T);
}

/** A written checklist item as the caller may read it. Gates nothing: the write is already authorized. */
async function projectChecklistResponse(
    trx: Knex.Transaction,
    tenant: string,
    user: IUserWithRoles,
    projectId: string,
    item: ITaskChecklistItem,
): Promise<ITaskChecklistItem> {
    const project = await ProjectModel.getById(trx, tenant, projectId);
    if (!project) throw new Error('Project not found');
    const { redactedFields } = await decideProjectResponseProjection(trx, tenant, user, project);
    return projectChecklistItems([item], redactedFields)[0] ?? ({} as ITaskChecklistItem);
}

/**
 * The task form replaces the whole checklist with what it was shown. Where the caller's read decision hides
 * every item, an empty replacement leaves the checklist alone and any other is refused. Hidden item fields
 * need nothing here: the write guard refuses the save.
 */
async function preserveUnreadableChecklist<T>(
    trx: Knex.Transaction,
    tenant: string,
    user: IUserWithRoles,
    projectId: string,
    taskId: string,
    submitted: T[],
): Promise<T[] | undefined> {
    const stored = await ProjectTaskModel.getChecklistItems(trx, tenant, taskId);
    if (stored.length === 0) return submitted;
    const project = await ProjectModel.getById(trx, tenant, projectId);
    if (!project) throw new Error('Project not found');
    const { redactedFields } = await decideProjectResponseProjection(trx, tenant, user, project);
    if (projectChecklistItems(stored, redactedFields).length > 0) return submitted;
    if (submitted.length === 0) return undefined;
    throw new Error('Permission denied: Cannot update redacted project field');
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

async function resolveTaskOwner(trx: Knex.Transaction, tenant: string, taskId: string) {
    const task = await getTenantTask(trx, tenant, taskId);
    if (!task) throw new Error('Task not found');
    const projectId = await resolveProjectIdForPhase(trx, tenant, task.phase_id);
    if (!projectId) throw new Error('Project not found for task');
    return { taskId: task.task_id, phaseId: task.phase_id, projectId };
}

/** Locks a dependency's tasks, then the row itself, which must still join those two tasks. */
async function lockDependency(
    trx: Knex.Transaction,
    tenant: string,
    dependency: { dependency_id: string; predecessor_task_id: string; successor_task_id: string },
    owners: Awaited<ReturnType<typeof resolveTaskOwner>>[],
): Promise<void> {
    await lockTaskOwners(trx, tenant, owners);
    const locked = await tenantScopedTable(trx, 'project_task_dependencies', tenant)
        .where({
            dependency_id: dependency.dependency_id,
            predecessor_task_id: dependency.predecessor_task_id,
            successor_task_id: dependency.successor_task_id,
        })
        .forUpdate().first('dependency_id');
    if (!locked) throw new Error('Dependency not found');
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
            await assertTaskWritePermission(trx, tenant, user);
            const descriptionSession = descriptionUpload ? await lockTaskDescriptionSession(trx, tenant, user, descriptionUpload) : null;
            if (descriptionSession && (descriptionSession.committed_task_id ?? descriptionSession.task_id) !== taskId) throw new Error('Description session task mismatch');
            if (descriptionSession?.state === 'discarded' && !descriptionSession.committed_task_id) throw new Error('Description session was discarded');

            const task = await getTenantTask(trx, tenant, taskId);
            if (!task) throw new Error('Task not found');
            const projectId = await resolveProjectIdForPhase(trx, tenant, task.phase_id);
            if (!projectId) {
                throw new Error('Project not found for task');
            }
            const access = await assertProjectActionAllowed(trx, tenant, user as IUserWithRoles, projectId, 'update');
            await lockTaskPhases(trx, tenant, [{ phaseId: task.phase_id, projectId }]);
            const existingTask = await lockTaskInPhase(trx, tenant, taskId, task.phase_id);
            const redactions = access.redactedFields;
            if (access.governed) assertGovernedTaskFieldsWritable(existingTask as Record<string, any>, taskData as Record<string, any>, redactions);
            if (taskData.assigned_to) {
                await assertTaskAssigneesInActorProjection(trx, tenant, user, [taskData.assigned_to], access);
            }
            // The edit form can repeat its current phase and order. Moves and reordering have dedicated actions.
            if (taskData.phase_id !== undefined && taskData.phase_id !== existingTask.phase_id) {
                throw new Error('Permission denied: Cannot change task phase through task edit');
            }
            const { checklist_items, phase_id: _phase, order_key: _order, tenant: _tenant, ...taskUpdateData } = taskData;
            const validatedTaskData = validateData(updateTaskSchema, taskUpdateData);
            let validatedChecklistItems = checklist_items === undefined
                ? undefined
                : validateArray(saveChecklistItemSchema, checklist_items);
            if (validatedChecklistItems !== undefined && redactions.length > 0) {
                validatedChecklistItems = await preserveUnreadableChecklist(
                    trx, tenant, user as IUserWithRoles, projectId, taskId, validatedChecklistItems,
                );
            }
            const existingChecklistItems = validatedChecklistItems === undefined
                ? []
                : await ProjectTaskModel.getChecklistItems(trx, tenant, taskId);
            const persistenceTaskData = { ...validatedTaskData, updated_at: new Date() };
            assertProjectChildFieldsWritable(redactions, 'project_tasks', Object.keys(persistenceTaskData));
            // Empty means no checklist row is written; an ordinary task edit must not meet the checklist guard.
            const checklistFields = checklistMutationFields(existingChecklistItems, validatedChecklistItems ?? []);
            if (checklistFields.length > 0) {
                assertProjectChildFieldsWritable(redactions, 'task_checklist_items', checklistFields);
            }

            if (descriptionSession || taskData.description !== undefined || taskData.description_rich_text !== undefined) {
                await validateTaskDescriptionImageReferences(trx, tenant, user, { ...existingTask, ...validatedTaskData }, descriptionUpload?.sessionId, existingTask, () => resolveMeetingDocumentBrowserActor(user, tenant));
            }
            const updatedTask = await ProjectTaskModel.updateTask(trx, tenant, taskId, persistenceTaskData as Partial<IProjectTask>, taskActor(user));
            if (descriptionSession) await commitTaskDescriptionImages(trx, tenant, user, descriptionSession, taskId, updatedTask, () => resolveMeetingDocumentBrowserActor(user, tenant));
            // Commit pending uploads first, then authorize and associate every copied image.
            if (descriptionSession || taskData.description !== undefined || taskData.description_rich_text !== undefined) {
                await associateCopiedTaskDescriptionImages(trx, tenant, user, taskId, updatedTask, 'task', existingTask, { identify: () => resolveMeetingDocumentBrowserActor(user!, tenant) });
            }
            if (validatedChecklistItems) {
                await saveProjectTaskChecklist(trx, tenant, taskActor(user), { taskId, items: validatedChecklistItems });
            }

            const finalTask = await ProjectTaskModel.getTaskById(trx, tenant, taskId);
            if (!finalTask) {
                throw new Error('Task not found after update');
            }
            return projectFamilyRow('task', finalTask, redactions);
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
    taskData: Omit<IProjectTask, 'task_id' | 'phase_id' | 'created_at' | 'updated_at' | 'tenant' | 'actual_hours'>,
    checklistItems: Omit<ITaskChecklistItem, 'checklist_item_id' | 'task_id' | 'created_at' | 'updated_at' | 'tenant'>[],
    descriptionUpload?: TaskDescriptionUploadScope
): Promise<IProjectTask | null | ProjectTaskActionError> => {
    try {
        const {knex: db} = await createTenantKnex();

        return await withTransaction(db, async (trx: Knex.Transaction) => {
            await checkPermission(user, 'project', 'update', trx);
            const descriptionSession = descriptionUpload ? await lockTaskDescriptionSession(trx, tenant, user, descriptionUpload) : null;
            if (descriptionSession && (descriptionSession.task_id || descriptionSession.phase_id !== phaseId)) throw new Error('Description session phase mismatch');
            if (descriptionSession?.committed_task_id) {
                const committed = await ProjectTaskModel.getTaskById(trx, tenant, descriptionSession.committed_task_id);
                if (!committed) return committed;
                const owner = await resolveTaskOwner(trx, tenant, committed.task_id);
                const hidden = await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, owner.projectId, 'update');
                return projectTaskWriteResponse(committed, hidden);
            }
            if (descriptionSession && descriptionSession.state !== 'open') throw new Error('Description session was discarded');
            const projectId = await resolveProjectIdForPhase(trx, tenant, phaseId);
            if (!projectId) {
                throw new Error('Project phase not found');
            }
            const validatedTaskData = validateData(createTaskInputSchema, taskData);
            const validatedChecklistItems = validateArray(createChecklistItemSchema, checklistItems);
            await validateTaskDescriptionImageReferences(trx, tenant, user, validatedTaskData as any, descriptionUpload?.sessionId, undefined, () => resolveMeetingDocumentBrowserActor(user, tenant));
            const redactions = await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, projectId, 'update');
            await lockTaskPhases(trx, tenant, [{ phaseId, projectId }]);
            const newTask = await createProjectTask(trx, tenant, taskActor(user), {
                phaseId,
                data: validatedTaskData as NewProjectTask,
            }, {
                beforeInsert: (row) => assertTaskMutationAllowed(
                    trx,
                    tenant,
                    user as IUserWithRoles,
                    [projectId],
                    Object.keys(row),
                    checklistMutationFields([], validatedChecklistItems),
                ),
            });

            if (descriptionSession) await commitTaskDescriptionImages(trx, tenant, user, descriptionSession, newTask.task_id, newTask, () => resolveMeetingDocumentBrowserActor(user, tenant));
            await associateCopiedTaskDescriptionImages(trx, tenant, user, newTask.task_id, newTask, undefined, undefined, { identify: () => resolveMeetingDocumentBrowserActor(user!, tenant) });

            await addProjectTaskChecklistItems(trx, tenant, taskActor(user), { taskId: newTask.task_id, items: validatedChecklistItems });

            const taskWithChecklist = await ProjectTaskModel.getTaskById(trx, tenant, newTask.task_id);
            return taskWithChecklist && projectTaskWriteResponse(taskWithChecklist, redactions);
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
            await assertTaskWritePermission(trx, tenant, user);

        try {
            const owner = await resolveTaskOwner(trx, tenant, taskId);
            const { redactedFields: redactions } = await assertProjectActionAllowed(
                trx, tenant, user as IUserWithRoles, owner.projectId, 'update',
            );
            assertProjectChildFieldsWritable(redactions, 'project_tasks', ['project_status_mapping_id', 'order_key']);

            await lockTaskPhases(trx, tenant, [owner]);
            const task = await lockTaskInPhase(trx, tenant, owner.taskId, owner.phaseId);

            // Validate the target status exists in the same project
            const targetStatus = await tenantScopedTable(trx, 'project_status_mappings', tenant)
                .where('project_status_mapping_id', projectStatusMappingId)
                .first();

            if (!targetStatus) {
                throw new Error('Target status not found');
            }
            if (targetStatus.project_id !== owner.projectId) {
                throw new Error('Target status not associated with task project');
            }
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
            }

            if (afterTaskId) {
                const afterTask = await tenantScopedTable(trx, 'project_tasks', tenant)
                    .where({ task_id: afterTaskId })
                    .first();
                if (!afterTask || afterTask.phase_id !== task.phase_id || afterTask.project_status_mapping_id !== projectStatusMappingId) {
                    throw new Error('Task reorder neighbor must belong to the same phase and status');
                }
                afterKey = afterTask?.order_key || null;
            }

            // With no neighbour to sit between, the card goes to the end of the target column.
            const orderKey = beforeKey || afterKey ? OrderingService.generateKeyForPosition(beforeKey, afterKey) : null;
            const { task: updatedTask } = await moveProjectTaskStatus(trx, tenant, taskActor(user), {
                taskId,
                statusMappingId: projectStatusMappingId,
                orderKey,
            });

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
            const task = await getTenantTask(trx, tenant, taskId);
            const projectId = task && await resolveProjectIdForPhase(trx, tenant, task.phase_id);
            if (!task || !projectId) {
                throw new Error('Project not found for task');
            }
            await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, [projectId], [
                { resource: 'task_checklist_items', fields: [...Object.keys(validatedData), 'task_id'] },
            ]);
            await lockTaskPhases(trx, tenant, [{ phaseId: task.phase_id, projectId }]);
            await lockTaskInPhase(trx, tenant, taskId, task.phase_id);
            const [item] = await addProjectTaskChecklistItems(trx, tenant, taskActor(user), { taskId, items: [validatedData] });
            return projectChecklistResponse(trx, tenant, user as IUserWithRoles, projectId, item);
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
            const item = await tenantScopedTable(trx, 'task_checklist_items', tenant)
                .where({ checklist_item_id: checklistItemId }).first('task_id');
            const source = item && await getTenantTask(trx, tenant, item.task_id);
            const projectId = source && await resolveProjectIdForPhase(trx, tenant, source.phase_id);
            if (!source || !projectId) throw new Error('Project not found for checklist item');
            // An item never changes task: the schema drops a submitted task_id and the writer has no
            // such column, so the owning task's project is the only one written and authorized.
            await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, [projectId], [
                { resource: 'task_checklist_items', fields: Object.keys(validatedData) },
            ]);
            await lockTaskPhases(trx, tenant, [{ phaseId: source.phase_id, projectId }]);
            await lockTaskInPhase(trx, tenant, source.task_id, source.phase_id);
            const lockedItem = await tenantScopedTable(trx, 'task_checklist_items', tenant)
                .where({ checklist_item_id: checklistItemId, task_id: source.task_id })
                .forUpdate().first('checklist_item_id');
            if (!lockedItem) throw new Error('Checklist item not found');
            const updatedItem = await updateProjectTaskChecklistItem(trx, tenant, taskActor(user), {
                taskId: source.task_id,
                itemId: checklistItemId,
                patch: validatedData,
            });
            return projectChecklistResponse(trx, tenant, user as IUserWithRoles, projectId, updatedItem);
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
            const item = await tenantScopedTable(trx, 'task_checklist_items', tenant)
                .where({ checklist_item_id: checklistItemId }).first('task_id');
            const source = item && await getTenantTask(trx, tenant, item.task_id);
            const projectId = source && await resolveProjectIdForPhase(trx, tenant, source.phase_id);
            if (!source || !projectId) throw new Error('Project not found for checklist item');
            await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, [projectId], [
                { resource: 'task_checklist_items', fields: ['task_id', 'item_name', 'description', 'assigned_to', 'completed', 'due_date', 'order_number'] },
            ]);
            await lockTaskPhases(trx, tenant, [{ phaseId: source.phase_id, projectId }]);
            await lockTaskInPhase(trx, tenant, source.task_id, source.phase_id);
            const lockedItem = await tenantScopedTable(trx, 'task_checklist_items', tenant)
                .where({ checklist_item_id: checklistItemId, task_id: source.task_id })
                .forUpdate().first('checklist_item_id');
            if (!lockedItem) throw new Error('Checklist item not found');
            await deleteProjectTaskChecklistItem(trx, tenant, taskActor(user), { taskId: source.task_id, itemId: checklistItemId });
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
            const { redactedFields } = await assertProjectActionAllowed(trx, tenant, user as IUserWithRoles, projectId, 'read');
            return projectChecklistItems(await ProjectTaskModel.getChecklistItems(trx, tenant, taskId), redactedFields);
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
            await checkPermission(user, 'project', 'delete', trx);
            const task = await getTenantTask(trx, tenant, taskId);
            const projectId = task && await resolveProjectIdForPhase(trx, tenant, task.phase_id);
            if (!task || !projectId) {
                throw new Error('Project not found for task');
            }
            await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, [projectId], [
                { resource: 'project_tasks', fields: ['task_id', 'tenant', 'phase_id', 'task_name', 'description', 'description_rich_text', 'start_date', 'due_date', 'estimated_hours', 'actual_hours', 'assigned_to', 'assigned_team_id', 'project_status_mapping_id', 'order_key', 'wbs_code', 'task_type_key', 'service_id', 'created_at', 'updated_at'] },
                { resource: 'task_checklist_items', fields: ['checklist_item_id', 'tenant', 'task_id', 'item_name', 'description', 'assigned_to', 'completed', 'due_date', 'order_number', 'created_at', 'updated_at'] },
                { resource: 'project_ticket_links', fields: ['link_id', 'tenant', 'project_id', 'phase_id', 'task_id', 'ticket_id', 'bill_under_project', 'created_at', 'updated_at'], cascade: true },
                { resource: 'task_resources', fields: ['tenant', 'assignment_id', 'task_id', 'assigned_to', 'additional_user_id', 'role', 'created_at', 'updated_at'], cascade: true },
                { resource: 'project_task_dependencies', fields: ['dependency_id', 'tenant', 'predecessor_task_id', 'successor_task_id', 'dependency_type', 'lead_lag_days', 'notes', 'created_at', 'updated_at'], cascade: true },
                { resource: 'tag_mappings', fields: ['mapping_id', 'tenant', 'tag_id', 'tagged_id', 'tagged_type', 'created_at', 'created_by'], cascade: true },
            ]);

            await lockTaskPhases(trx, tenant, [{ phaseId: task.phase_id, projectId }]);
            await lockTaskInPhase(trx, tenant, taskId, task.phase_id);
            await deleteProjectTasks(trx, tenant, taskActor(user), [taskId], {
                // C6: return staging claims on the task (and detach installed lines / boxes) so nothing is left phantom-claimed.
                beforeDelete: () => releaseStagingForTask(trx, tenant, taskId, user.user_id),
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
    const redactions = await assertProjectMutationAllowed(trx, tenant, user, projectId, [
        { resource: 'project_ticket_links', fields: ['project_id', 'phase_id', 'task_id', 'ticket_id', 'bill_under_project'] },
    ]);
    await lockTaskPhases(trx, tenant, [{ phaseId, projectId }]);
    if (taskId) {
        const task = await tenantScopedTable(trx, 'project_tasks', tenant)
            .where({ task_id: taskId }).forUpdate().first('phase_id');
        if (!task || task.phase_id !== phaseId) {
            throw new Error('Task not found in requested project phase');
        }
        const taskProjectId = await resolveProjectIdForTask(trx, tenant, taskId);
        if (!taskProjectId || taskProjectId !== projectId) {
            throw new Error('Project not found for task');
        }
        await assertProjectMutationAllowed(trx, tenant, user, taskProjectId, 'update');
    }
    const link = await ProjectTaskModel.addTaskTicketLink(trx, tenant, projectId, taskId, ticketId, phaseId, billUnderProject);
    return writtenRelationRow(link, redactions, 'project_ticket_links');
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
            if (link.phase_id) await lockTaskPhases(trx, tenant, [{ phaseId: link.phase_id, projectId }]);
            if (link.task_id) {
                const task = await tenantScopedTable(trx, 'project_tasks', tenant)
                    .where({ task_id: link.task_id }).forUpdate().first('phase_id');
                if (!task || (link.phase_id && task.phase_id !== link.phase_id)
                    || await resolveProjectIdForPhase(trx, tenant, task.phase_id) !== projectId) {
                    throw new Error('Task not found for task ticket link');
                }
            }
            const lockedLink = await tenantScopedTable(trx, 'project_ticket_links', tenant)
                .where({ link_id: linkId, project_id: projectId, phase_id: link.phase_id, task_id: link.task_id })
                .forUpdate().first('link_id');
            if (!lockedLink) throw new Error('Task not found for task ticket link');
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
            const { redactedFields } = await assertProjectActionAllowed(trx, tenant, user as IUserWithRoles, projectId, 'read');
            const links = await ProjectTaskModel.getTaskTicketLinks(trx, tenant, taskId);
            const allowedTicketIds = await filterAuthorizedTicketIds(
                trx,
                tenant,
                user as IUserWithRoles,
                links.map((link) => link.ticket_id)
            );
            return projectTaskRelationRows(
                links.map((link) => applyTicketLinkRestriction(link, allowedTicketIds)),
                redactedFields,
                'project_ticket_links',
            );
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
            return linkedTasks.flatMap((task) => {
                const owningProjectId = projectByTask.get(task.task_id);
                const ownershipMismatch = !owningProjectId || owningProjectId !== task.project_id;
                const decision = owningProjectId ? decisionsByProject.get(owningProjectId) : undefined;
                const denied = !decision?.allowed || isWholeProjectRedacted(decision.redactedFields ?? []);
                const isAssigned = isAdmin || (assigneesByTask.get(task.task_id)?.has(user.user_id) ?? false);
                const redactedFields = decision?.redactedFields ?? [];
                if (decision?.allowed && !isWholeProjectRedacted(redactedFields)
                    && !isProjectTaskRelationReadable(redactedFields, 'project_ticket_links')) {
                    return [];
                }
                const hiddenTaskName = isProjectChildFieldRedacted(redactedFields, 'project_tasks', 'task_name');
                const hiddenProjectName = isProjectFieldRedacted(redactedFields, 'project_name');
                const hiddenPhaseName = isProjectChildFieldRedacted(redactedFields, 'project_phases', 'phase_name');
                const hiddenStatus = isProjectChildFieldRedacted(redactedFields, 'project_status_mappings', 'custom_name')
                    || isProjectChildFieldRedacted(redactedFields, 'statuses', 'name')
                    || isProjectChildFieldRedacted(redactedFields, 'standard_statuses', 'name');
                const hiddenIsClosed = isProjectChildFieldRedacted(redactedFields, 'statuses', 'is_closed')
                    || isProjectChildFieldRedacted(redactedFields, 'standard_statuses', 'is_closed');
                if (denied || ownershipMismatch || !isAssigned) {
                    return [{ ...task, task_name: '', project_name: null, phase_name: null, status_name: null, is_closed: null, restricted: true }];
                }
                const hiddenBilling = isProjectChildFieldRedacted(redactedFields, 'project_ticket_links', 'bill_under_project');
                const visible: ITicketLinkedTask = {
                    ...task,
                    task_name: hiddenTaskName ? '' : task.task_name,
                    project_name: hiddenProjectName ? null : task.project_name,
                    phase_name: hiddenPhaseName ? null : task.phase_name,
                    status_name: hiddenStatus ? null : task.status_name,
                    is_closed: hiddenStatus || hiddenIsClosed ? null : task.is_closed,
                    restricted: hiddenTaskName || hiddenProjectName || hiddenPhaseName || hiddenStatus || hiddenIsClosed,
                };
                if (hiddenBilling) {
                    delete (visible as Partial<ITicketLinkedTask>).bill_under_project;
                    delete (visible as Partial<ITicketLinkedTask>).bills_as_project_time;
                }
                return [visible];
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
            const access = await assertProjectActionAllowed(trx, tenant, user as IUserWithRoles, projectId, 'read');
            const redactions = access.redactedFields;

            // Get phase to get its WBS code
            const phase = await tenantScopedTable(trx, 'project_phases', tenant)
                .where({ phase_id: phaseId })
                .first();

            if (!phase) {
                throw new Error('Phase not found');
            }

            // Get all tasks for this phase
            const tasks = await ProjectTaskModel.getTasksByPhase(trx, tenant, phaseId);

            // Get all related data in parallel
            const taskIds = tasks.map(t => t.task_id);
            const [ticketLinksArray, taskResourcesArray, checklistItemsArray, tagsArray, predecessorsArray, successorsArray] = await Promise.all([
                taskIds.length > 0 ? ProjectTaskModel.getTaskTicketLinksForTasks(trx, tenant, taskIds) : [],
                taskIds.length > 0 ? ProjectTaskModel.getTaskResourcesForTasks(trx, tenant, taskIds) : [],
                taskIds.length > 0
                    ? tenantScopedTable(trx, 'task_checklist_items', tenant)
                        .whereIn('task_id', taskIds)
                        .orderBy('order_number')
                    : [],
                taskIds.length > 0
                    ? findTagsByEntityIds(taskIds, 'project_task').catch((error) => {
                        console.error('Failed to load project task tags:', error);
                        return [];
                    })
                : [],
                // Fetch dependencies where task is the successor (predecessors of task)
                taskIds.length > 0
                    ? projectTaskDependencyTaskQuery(trx, tenant, 'predecessor_task_id')
                        .whereIn('ptd.successor_task_id', taskIds)
                        .select('ptd.*', 'pt.task_name as predecessor_task_name', 'pt.wbs_code as predecessor_wbs_code', 'pt.task_type_key as predecessor_task_type_key')
                    : [],
                // Fetch dependencies where task is the predecessor (successors of task)
                taskIds.length > 0
                    ? projectTaskDependencyTaskQuery(trx, tenant, 'successor_task_id')
                        .whereIn('ptd.predecessor_task_id', taskIds)
                        .select('ptd.*', 'pt.task_name as successor_task_name', 'pt.wbs_code as successor_wbs_code', 'pt.task_type_key as successor_task_type_key')
                    : []
            ]);
            const safeTagsArray = isTagActionError(tagsArray) ? [] : tagsArray;
            if (isTagActionError(tagsArray)) {
                console.warn('[getProjectTasksByPhase] Failed to load task tags:', tagsArray);
            }

            const [safePredecessorDeps, safeSuccessorDeps] = await Promise.all([
                projectDependencyEndpointsForDisplay(trx, tenant, user as IUserWithRoles, predecessorsArray as Array<Record<string, any>>, 'predecessor', 'predecessor_task_name', 'predecessor_wbs_code', redactions),
                projectDependencyEndpointsForDisplay(trx, tenant, user as IUserWithRoles, successorsArray as Array<Record<string, any>>, 'successor', 'successor_task_name', 'successor_wbs_code', redactions),
            ]);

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
            const checklistItems = projectChecklistItemsByTask<ITaskChecklistItem>(checklistItemsArray, redactions);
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

            // Process predecessors (dependencies where task is the successor)
            for (const dep of safePredecessorDeps) {
                const taskId = dep.successor_task_id;
                if (!taskDependencies[taskId]) {
                    taskDependencies[taskId] = { predecessors: [], successors: [] };
                }
                taskDependencies[taskId].predecessors.push({
                    ...dep,
                    predecessor_task: {
                        task_id: dep.predecessor_task_id,
                        task_name: dep.predecessor_task_name,
                        wbs_code: dep.predecessor_wbs_code,
                        task_type_key: dep.predecessor_task_type_key
                    }
                } as IProjectTaskDependency);
            }

            // Process successors (dependencies where task is the predecessor)
            for (const dep of safeSuccessorDeps) {
                const taskId = dep.predecessor_task_id;
                if (!taskDependencies[taskId]) {
                    taskDependencies[taskId] = { predecessors: [], successors: [] };
                }
                taskDependencies[taskId].successors.push({
                    ...dep,
                    successor_task: {
                        task_id: dep.successor_task_id,
                        task_name: dep.successor_task_name,
                        wbs_code: dep.successor_wbs_code,
                        task_type_key: dep.successor_task_type_key
                    }
                } as IProjectTaskDependency);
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
                tasks: projectFamilyRows('task', tasks, redactions),
                ticketLinks: projectTaskRelationByTask(ticketLinks, redactions, 'project_ticket_links'),
                taskResources: projectTaskRelationByTask(taskResources, redactions, 'task_resources'),
                taskDependencies,
                checklistItems,
                taskTags: projectTaskRelationByTask(taskTags, redactions, 'tag_mappings'),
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
            const owner = await resolveTaskOwner(trx, tenant, taskId);
            const access = await assertProjectActionAllowed(trx, tenant, user as IUserWithRoles, owner.projectId, 'update');
            assertProjectChildFieldsWritable(access.redactedFields, 'task_resources', [
                'tenant', 'assignment_id', 'task_id', 'assigned_to', 'additional_user_id', 'role', 'created_at', 'updated_at',
            ]);
            await assertTaskAssigneesInActorProjection(trx, tenant, user, [userId], access);
            await lockTaskOwners(trx, tenant, [owner]);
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
            const owner = await resolveTaskOwner(trx, tenant, taskId);
            const { projectId } = owner;
            const access = await assertProjectActionAllowed(trx, tenant, user as IUserWithRoles, projectId, 'update');
            assertProjectChildFieldsWritable(access.redactedFields, 'task_resources', [
                'tenant', 'assignment_id', 'task_id', 'assigned_to', 'additional_user_id', 'role', 'created_at', 'updated_at',
            ]);
            await assertTaskAssigneesInActorProjection(trx, tenant, user, userIds, access);

            await lockTaskPhases(trx, tenant, [owner]);
            const task = await lockTaskInPhase(trx, tenant, owner.taskId, owner.phaseId);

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

            const resources = projectTaskRelationRows(
                await ProjectTaskModel.getTaskResources(trx, tenant, taskId), access.redactedFields, 'task_resources',
            );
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
        await withTransaction(db, async (trx: Knex.Transaction) => {
            await checkPermission(user, 'project', 'update', trx);

            const owner = await resolveTaskOwner(trx, tenant, taskId);
            await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, owner.projectId, [
                { resource: 'project_tasks', fields: ['assigned_team_id', 'assigned_to', 'updated_at'] },
                { resource: 'task_resources', fields: ['tenant', 'assignment_id', 'task_id', 'assigned_to', 'additional_user_id', 'role', 'created_at', 'updated_at'] },
            ]);

            await lockTaskPhases(trx, tenant, [owner]);
            await lockTaskInPhase(trx, tenant, owner.taskId, owner.phaseId);

            const team = await tenantScopedTable(trx, 'teams', tenant)
                .where({ team_id: teamId })
                .first();
            if (!team) {
                throw new Error('Team not found');
            }
            if (!team.manager_id) {
                throw new Error('Team lead not found');
            }

            const teamMembersQuery = tenantScopedTable(trx, 'team_members', tenant);
            tenantDb(trx, tenant).tenantJoin(teamMembersQuery, 'users', 'team_members.user_id', 'users.user_id');
            const teamMembers = await teamMembersQuery
                .where({ 'team_members.team_id': teamId })
                .andWhere('users.is_inactive', false)
                .select('team_members.user_id') as Array<{ user_id: string }>;

            // Assigning a team makes that team's lead the task's primary agent,
            // overwriting any previous primary (e.g. the prior team's lead).
            const assignedTo: string = team.manager_id;

            // The new lead can't be both primary and an additional resource
            // (CHECK assigned_to != additional_user_id + unique index), so drop
            // any existing resource row for them before promoting to primary.
            await tenantScopedTable(trx, 'task_resources', tenant)
                .where({ task_id: taskId, additional_user_id: assignedTo })
                .delete();

            await assignProjectTask(trx, tenant, taskActor(user), { taskId, userId: assignedTo, teamId });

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
        });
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

            const owner = await resolveTaskOwner(trx, tenant, taskId);
            await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, owner.projectId, [
                { resource: 'project_tasks', fields: ['assigned_team_id', 'assigned_to', 'updated_at'] },
                { resource: 'task_resources', fields: ['tenant', 'assignment_id', 'task_id', 'assigned_to', 'additional_user_id', 'role', 'created_at', 'updated_at'] },
            ]);

            await lockTaskPhases(trx, tenant, [owner]);
            const task = await lockTaskInPhase(trx, tenant, owner.taskId, owner.phaseId);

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

            await assignProjectTask(trx, tenant, taskActor(user), { taskId, teamId: null, ...(clearPrimary ? { userId: null } : {}) });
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
            const assignment = await tenantScopedTable(trx, 'task_resources', tenant)
                .where({ assignment_id: assignmentId }).first('task_id');
            if (!assignment) {
                throw new Error('Project not found for task resource assignment');
            }
            const owner = await resolveTaskOwner(trx, tenant, assignment.task_id);
            await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, [owner.projectId], [
                { resource: 'task_resources', fields: ['tenant', 'assignment_id', 'task_id', 'assigned_to', 'additional_user_id', 'role', 'created_at', 'updated_at'] },
            ]);
            await lockTaskOwners(trx, tenant, [owner]);
            const lockedAssignment = await tenantScopedTable(trx, 'task_resources', tenant)
                .where({ assignment_id: assignmentId, task_id: owner.taskId })
                .forUpdate().first('assignment_id');
            if (!lockedAssignment) throw new Error('Task not found');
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
            const { redactedFields } = await assertProjectActionAllowed(trx, tenant, user as IUserWithRoles, projectId, 'read');
            return projectTaskRelationRows(
                await ProjectTaskModel.getTaskResources(trx, tenant, taskId),
                redactedFields,
                'task_resources',
            );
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
            // A task moved to another project takes its links with it while the project lock is awaited.
            const lockedLink = await tenantScopedTable(trx, 'project_ticket_links', tenant)
                .where({ link_id: linkId, project_id: projectId }).forUpdate().first('link_id');
            if (!lockedLink) throw new Error('Task not found for task ticket link');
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
            // Delete only the links covered by the locked projects; one that appeared elsewhere aborts the request.
            const links = await tenantScopedTable(trx, 'project_ticket_links', tenant)
                .where({ ticket_id: ticketId }).orderBy('link_id').forUpdate()
                .select<{ link_id: string; project_id: string }[]>('link_id', 'project_id');
            const lockedProjects = new Set(sortedIds(projectIds));
            if (links.some((link) => !lockedProjects.has(link.project_id.toLowerCase()))) {
                throw new Error('Ticket links changed while resolving deletion. Please try again.');
            }
            await ProjectTaskModel.deleteTaskTicketLinksByTicketId(trx, tenant, ticketId, links.map((link) => link.link_id));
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
): Promise<IProjectTask | ProjectTaskActionError> => {
    try {
        const {knex: db} = await createTenantKnex();

        return await withTransaction(db, async (trx: Knex.Transaction) => {
            await checkPermission(user, 'project', 'update', trx);

            // Get the existing task to preserve its data
            const sourceTask = await ProjectTaskModel.getTaskById(trx, tenant, taskId);
            if (!sourceTask) {
                throw new Error('Task not found');
            }
            const sourceProjectId = await resolveProjectIdForPhase(trx, tenant, sourceTask.phase_id);
            if (!sourceProjectId) {
                throw new Error('Project not found for source task');
            }

            // Get the new phase to access its project and WBS code
            const newPhase = await ProjectModel.getPhaseById(trx, tenant, newPhaseId);
            if (!newPhase) {
                throw new Error('Target phase not found');
            }
            const redactions = await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, [sourceProjectId, newPhase.project_id], 'update');

            // Get the current phase to check if this is a cross-project move
            const currentPhase = await ProjectModel.getPhaseById(trx, tenant, sourceTask.phase_id);
            if (!currentPhase) {
                throw new Error('Current phase not found');
            }

            await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, [sourceProjectId, newPhase.project_id], [
                { resource: 'project_tasks', fields: ['phase_id', 'wbs_code', 'project_status_mapping_id', 'order_key', 'task_name', 'description', 'description_rich_text', 'assigned_to', 'estimated_hours', 'actual_hours', 'due_date', 'updated_at'] },
                { resource: 'project_ticket_links', fields: ['project_id', 'phase_id'], cascade: true },
                { resource: 'project_status_mappings', fields: ['project_status_mapping_id', 'tenant', 'project_id', 'phase_id', 'standard_status_id', 'is_standard', 'custom_name', 'display_order', 'is_visible', 'created_at', 'updated_at'] },
            ]);

            await lockTaskPhases(trx, tenant, [
                { phaseId: sourceTask.phase_id, projectId: sourceProjectId },
                { phaseId: newPhase.phase_id, projectId: newPhase.project_id },
            ]);
            const existingTask = await lockTaskInPhase(trx, tenant, taskId, sourceTask.phase_id);

            // Always use the provided status mapping ID if it exists
            let finalStatusMappingId = newStatusMappingId || existingTask.project_status_mapping_id;

            // Preserve the existing cross-project remapping behavior.
            // Same-project phase-aware remapping is handled in the branch below.
            if (currentPhase.project_id !== newPhase.project_id && !newStatusMappingId) {
                // Get current status mapping
                const currentMapping = await ProjectModel.getProjectStatusMapping(trx, tenant, existingTask.project_status_mapping_id);
                if (!currentMapping) {
                    throw new Error('Current status mapping not found');
                }

                // Get all status mappings for the new project
                const newProjectMappings = await ProjectModel.getProjectStatusMappings(trx, tenant, newPhase.project_id);

                // If no mappings exist in the target project, create default ones
                if (!newProjectMappings || newProjectMappings.length === 0) {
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
                    // Fetch the newly created mappings
                    const updatedMappings = await ProjectModel.getProjectStatusMappings(trx, tenant, newPhase.project_id);
                    if (!updatedMappings || updatedMappings.length === 0) {
                        throw new Error('Default project status mapping creation produced no mappings for the target project.');
                    }
                    finalStatusMappingId = updatedMappings[0].project_status_mapping_id;
                } else {
                    let equivalentMapping: IProjectStatusMapping | undefined;

                    if (currentMapping.is_standard && currentMapping.standard_status_id) {
                        // If it's a standard status, find mapping with same standard_status_id
                        equivalentMapping = newProjectMappings.find(m =>
                            m.is_standard && m.standard_status_id === currentMapping.standard_status_id
                        );
                    } else if (currentMapping.status_id) {
                        // For custom status, try to match by custom name
                        const currentStatus = await ProjectModel.getCustomStatus(trx, tenant, currentMapping.status_id);
                        if (currentStatus) {
                            equivalentMapping = newProjectMappings.find(m =>
                                !m.is_standard && m.custom_name === currentMapping.custom_name
                            );
                        }
                    }

                    if (!equivalentMapping) {
                        // If no equivalent found, use first available status
                        equivalentMapping = newProjectMappings[0];
                    }

                    if (!equivalentMapping) {
                        throw new Error('No valid status mapping found in target project');
                    }

                    finalStatusMappingId = equivalentMapping.project_status_mapping_id;
                }
            } else if (currentPhase.project_id === newPhase.project_id && currentPhase.phase_id !== newPhase.phase_id && !newStatusMappingId) {
                const currentMapping = await getProjectStatusMappingDetails(trx, tenant, existingTask.project_status_mapping_id);
                if (!currentMapping) {
                    throw new Error('Current status mapping not found');
                }

                const targetPhaseMappings = await getEffectiveProjectStatusMappings(
                    trx,
                    tenant,
                    newPhase.project_id,
                    newPhase.phase_id
                );

                if (targetPhaseMappings.length === 0) {
                    throw new Error('No valid status mappings found in target phase');
                }

                const resolvedMapping = resolveSameProjectTargetStatusMapping(currentMapping, targetPhaseMappings);
                if (!resolvedMapping) {
                    throw new Error('No valid status mappings found in target phase');
                }

                finalStatusMappingId = resolvedMapping.project_status_mapping_id;
            }

            const targetMapping = await ProjectModel.getProjectStatusMapping(trx, tenant, finalStatusMappingId);
            if (!targetMapping || targetMapping.project_id !== newPhase.project_id
                || (targetMapping.phase_id !== null && targetMapping.phase_id !== newPhaseId)) {
                throw new Error('Target status mapping not associated with target phase');
            }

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

            // With no neighbour to sit between, the task goes to the end of the target column.
            const orderKey = beforeKey || afterKey ? OrderingService.generateKeyForPosition(beforeKey, afterKey) : null;
            const { task: updatedTask } = await moveProjectTaskToPhase(trx, tenant, taskActor(user), {
                taskId,
                phaseId: newPhaseId,
                statusMappingId: finalStatusMappingId,
                orderKey,
            });

            return projectTaskWriteResponse(updatedTask, redactions);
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

/** A stored task as a read shows it, under both spellings a field rule may take. */
function readableTaskValues(task: IProjectTask, redactedFields: readonly string[]): Partial<IProjectTask> {
    if (redactedFields.length === 0) return task;
    const readable = projectReadableRecord('task', task, redactedFields) ?? {};
    return Object.fromEntries(Object.entries(readable)
        .filter(([field]) => !isProjectChildFieldRedacted(redactedFields, 'project_tasks', field)));
}

/** The status a task takes when none is chosen or copied: the target phase's first, creating the defaults if need be. */
async function defaultStatusMappingId(
    trx: Knex.Transaction,
    tenant: string,
    projectId: string,
    phaseId: string,
): Promise<string> {
    let mappings = await getEffectiveProjectStatusMappings(trx, tenant, projectId, phaseId);
    if (mappings.length === 0) {
        for (const status of await ProjectModel.getStandardStatusesByType(trx, tenant, 'project_task')) {
            await ProjectModel.addProjectStatusMapping(trx, tenant, projectId, {
                standard_status_id: status.standard_status_id,
                is_standard: true,
                custom_name: null,
                display_order: status.display_order,
                is_visible: true,
            });
        }
        mappings = await getEffectiveProjectStatusMappings(trx, tenant, projectId, phaseId);
    }
    if (mappings.length === 0) throw new Error('Target project has no status mappings after default mapping bootstrap.');
    return mappings[0].project_status_mapping_id;
}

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
            // Use 'create' permission as we are creating a new task entity
            await checkPermission(user, 'project', 'create', trx);

            // 1. Fetch original task, new phase, and current phase
            const sourceTask = await ProjectTaskModel.getTaskById(trx, tenant, originalTaskId);
            if (!sourceTask) {
                throw new Error('Original task not found');
            }
            const sourceProjectId = await resolveProjectIdForPhase(trx, tenant, sourceTask.phase_id);
            if (!sourceProjectId) {
                throw new Error('Project not found for source task');
            }

            const newPhase = await ProjectModel.getPhaseById(trx, tenant, newPhaseId);
            if (!newPhase) {
                throw new Error('Target phase not found');
            }
            const redactions = await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, [sourceProjectId, newPhase.project_id], 'update');

            const currentPhase = await ProjectModel.getPhaseById(trx, tenant, sourceTask.phase_id);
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

            await lockTaskPhases(trx, tenant, [
                { phaseId: sourceTask.phase_id, projectId: sourceProjectId },
                { phaseId: newPhase.phase_id, projectId: newPhase.project_id },
            ]);
            const originalTask = await lockTaskInPhase(trx, tenant, originalTaskId, sourceTask.phase_id);

            // One read decision on the source, under the locks. Everything copied comes from what it shows, so a
            // duplicate never reveals hidden data in the destination.
            const sourceProject = await ProjectModel.getById(trx, tenant, sourceProjectId);
            if (!sourceProject) throw new Error('Project not found');
            const sourceRead = await decideProjectResponseProjection(trx, tenant, user as IUserWithRoles, sourceProject);
            if (!sourceRead.allowed) throw new Error('Permission denied: Cannot read project');
            const source = readableTaskValues(originalTask, sourceRead.redactedFields);
            if (!source.task_name) throw new Error('Permission denied: Cannot duplicate a task whose name is hidden');

            // 2. Determine finalStatusMappingId (reuse logic from moveTaskToPhase)
            let finalStatusMappingId = options?.newStatusMappingId || originalTask.project_status_mapping_id;

            // A hidden source status is not carried over, not even as its equivalent.
            if (!options?.newStatusMappingId && !source.project_status_mapping_id) {
                finalStatusMappingId = await defaultStatusMappingId(trx, tenant, newPhase.project_id, newPhaseId);
            } else if (currentPhase.project_id !== newPhase.project_id && !options?.newStatusMappingId) {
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

            // 3. Prepare new task data
            const newTaskData: Omit<IProjectTask, 'task_id' | 'phase_id' | 'wbs_code' | 'created_at' | 'updated_at' | 'tenant' | 'actual_hours'> = {
                task_name: source.task_name + ' (Copy)', // Add (Copy) suffix
                description: source.description ?? null,
                description_rich_text: source.description_rich_text ?? null,
                start_date: source.start_date ?? null,
                due_date: source.due_date ?? null,
                estimated_hours: source.estimated_hours ?? null,
                assigned_to: options?.duplicatePrimaryAssignee ? source.assigned_to ?? null : null,
                project_status_mapping_id: finalStatusMappingId,
                task_type_key: source.task_type_key || 'task',
                // Fields omitted: task_id, phase_id, wbs_code, created_at, updated_at, tenant (handled by model)
            };

            // 4. Create the new task
            const newTask = await createProjectTask(trx, tenant, taskActor(user), { phaseId: newPhaseId, data: newTaskData });
            await associateCopiedTaskDescriptionImages(trx, tenant, user, newTask.task_id, newTaskData, undefined, undefined, { identify: () => resolveMeetingDocumentBrowserActor(user!, tenant) });

            // 5. Optionally duplicate related data
            // Duplicate Checklist Items
            if (options?.duplicateChecklist) {
                const originalChecklistItems = projectChecklistItems(
                    await ProjectTaskModel.getChecklistItems(trx, tenant, originalTaskId),
                    sourceRead.redactedFields,
                ).filter((item) => item.item_name);
                await addProjectTaskChecklistItems(trx, tenant, taskActor(user), { taskId: newTask.task_id, items: originalChecklistItems });
            }

            // Duplicate Additional Assignees (Task Resources)
            // An additional agent sits beside a primary one, so a copy without a primary takes none.
            if (options?.duplicateAdditionalAssignees && newTaskData.assigned_to) {
                const originalResources = projectTaskRelationRows(
                    await ProjectTaskModel.getTaskResources(trx, tenant, originalTaskId),
                    sourceRead.redactedFields,
                    'task_resources',
                ).filter((resource) => resource.additional_user_id);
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
                const originalTicketLinks = projectTaskRelationRows(
                    await ProjectTaskModel.getTaskTicketLinks(trx, tenant, originalTaskId),
                    sourceRead.redactedFields,
                    'project_ticket_links',
                ).filter((link) => link.ticket_id);
                // A copy must never start billing time: a hidden billing flag is stored as reference-only.
                const billingHidden = isProjectChildFieldRedacted(sourceRead.redactedFields, 'project_ticket_links', 'bill_under_project');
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
                        billingHidden ? false : link.bill_under_project ?? true
                    );
                }
            }

            // 6. Return the newly created task object
            // Fetch again to potentially include relations if needed, though addTask returns the core task
            const finalNewTask = await ProjectTaskModel.getTaskById(trx, tenant, newTask.task_id);
            if (!finalNewTask) {
                throw new Error("Duplicated project task could not be reloaded after insert.");
            }
            return projectTaskWriteResponse(finalNewTask, redactions);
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
            const access = await assertProjectActionAllowed(trx, tenant, user as IUserWithRoles, projectId, 'read');
            const redactions = access.redactedFields;

            // Example of proper tenant handling in JOINs:
            // Each JOIN includes an andOn clause to match tenants across tables,
            // ensuring data isolation between tenants even in complex queries
            const taskQuery = tenantScopedTable(trx, 'project_tasks', tenant);
            const db = tenantDb(trx, tenant);
            db.tenantJoin(taskQuery, 'project_phases', 'project_tasks.phase_id', 'project_phases.phase_id', { type: 'left' });
            db.tenantJoin(
                taskQuery,
                'project_status_mappings',
                'project_tasks.project_status_mapping_id',
                'project_status_mappings.project_status_mapping_id',
                { type: 'left' }
            );
            db.tenantJoin(taskQuery, 'users as assigned_user', 'project_tasks.assigned_to', 'assigned_user.user_id', { type: 'left' });
            const task = await taskQuery
                .where('project_tasks.task_id', taskId)
                .select(
                    'project_tasks.*',
                    'project_phases.phase_name',
                    'project_phases.project_id',
                    'project_status_mappings.status_id',
                    'assigned_user.first_name as assigned_to_first_name',
                    'assigned_user.last_name as assigned_to_last_name'
                )
                .first();

            if (!task) {
                throw new Error('Task not found');
            }

            // Get additional data needed for TaskEdit
            const [checklistItems, ticketLinks, resources] = await Promise.all([
                ProjectTaskModel.getChecklistItems(trx, tenant, taskId),
                ProjectTaskModel.getTaskTicketLinks(trx, tenant, taskId),
                ProjectTaskModel.getTaskResources(trx, tenant, taskId)
            ]);

            const allowedTicketIds = await filterAuthorizedTicketIds(
                trx,
                tenant,
                user as IUserWithRoles,
                ticketLinks.map((link) => link.ticket_id)
            );
            const authorizedTicketLinks = ticketLinks.map((link) => applyTicketLinkRestriction(link, allowedTicketIds));

            return {
                ...projectFamilyRow('task', task, redactions),
                checklist_items: projectChecklistItems(checklistItems, redactions),
                ticket_links: projectTaskRelationRows(authorizedTicketLinks, redactions, 'project_ticket_links'),
                resources: projectTaskRelationRows(resources, redactions, 'task_resources')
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

            const owner = await resolveTaskOwner(trx, tenant, taskId);
            await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, owner.projectId, [
                { resource: 'project_tasks', fields: ['order_key', 'updated_at'] },
            ]);

            await lockTaskPhases(trx, tenant, [owner]);
            const task = await lockTaskInPhase(trx, tenant, owner.taskId, owner.phaseId);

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
            await reorderProjectTask(trx, tenant, taskId, newOrderKey);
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
            if (tasks.length === 0) return;
            const owners = await Promise.all(tasks.map(task => resolveTaskOwner(trx, tenant, task.taskId)));
            await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, owners.map(owner => owner.projectId), [
                { resource: 'project_tasks', fields: ['wbs_code', 'updated_at'] },
            ]);

            await lockTaskOwners(trx, tenant, owners);
            await reorderProjectTasksByWbs(trx, tenant, tasks.map((task, index) => ({
                ...task,
                taskId: owners[index].taskId,
            })));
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
            await lockTaskPhases(trx, tenant, [{ phaseId, projectId }]);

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
            const owners = await Promise.all([predecessorTaskId, successorTaskId]
                .map((taskId) => resolveTaskOwner(trx as Knex.Transaction, tenant, taskId)));
            // The union of both tasks' projects: a dependency belongs to each of them.
            const redactions = await assertProjectMutationAllowed(trx as Knex.Transaction, tenant, user as IUserWithRoles, owners.map((owner) => owner.projectId), [
                { resource: 'project_task_dependencies', fields: ['dependency_id', 'tenant', 'predecessor_task_id', 'successor_task_id', 'dependency_type', 'lead_lag_days', 'notes', 'created_at', 'updated_at'] },
            ]);
            await lockTaskOwners(trx as Knex.Transaction, tenant, owners);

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

            return writtenRelationRow(dependency, redactions, 'project_task_dependencies');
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
            const { redactedFields: redactions } = await assertProjectActionAllowed(trx, tenant, user as IUserWithRoles, projectId, 'read');

            const dependencies = await TaskDependencyModel.getTaskDependencies(trx, tenant, taskId);
            const [predecessors, successors] = await Promise.all([
                projectDependencyEndpointsForDisplay(trx, tenant, user as IUserWithRoles, dependencies.predecessors as Array<Record<string, any>>, 'predecessor', 'predecessor_task_name', 'predecessor_task_wbs_code', redactions),
                projectDependencyEndpointsForDisplay(trx, tenant, user as IUserWithRoles, dependencies.successors as Array<Record<string, any>>, 'successor', 'successor_task_name', 'successor_task_wbs_code', redactions),
            ]);
            return { predecessors, successors } as typeof dependencies;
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
        const owners = await Promise.all([dependency.predecessor_task_id, dependency.successor_task_id]
            .map((taskId) => resolveTaskOwner(trx as Knex.Transaction, tenant, taskId)));
        await assertProjectMutationAllowed(trx as Knex.Transaction, tenant, user as IUserWithRoles, owners.map((owner) => owner.projectId), [
                { resource: 'project_task_dependencies', fields: ['dependency_id', 'tenant', 'predecessor_task_id', 'successor_task_id', 'dependency_type', 'lead_lag_days', 'notes', 'created_at', 'updated_at'] },
        ]);
        await lockDependency(trx as Knex.Transaction, tenant, dependency, owners);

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

            const owners = await Promise.all([dependency.predecessor_task_id, dependency.successor_task_id]
                .map((taskId) => resolveTaskOwner(trx, tenant, taskId)));
            const redactions = await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, owners.map((owner) => owner.projectId), [
                { resource: 'project_task_dependencies', fields: ['lead_lag_days', 'notes', 'updated_at'] },
            ]);
            await lockDependency(trx, tenant, dependency, owners);

            const updated = await TaskDependencyModel.updateDependency(trx, tenant, dependencyId, validatedData);
            return writtenRelationRow(updated, redactions, 'project_task_dependencies');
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
            const access = await assertProjectActionAllowed(trx, tenant, user as IUserWithRoles, projectId, 'read');
            const redactions = access.redactedFields;

            const task = await tenantScopedTable(trx, 'project_tasks', tenant)
                .where('project_tasks.task_id', taskId)
                .first();

            return task ? projectFamilyRow('task', task, redactions) : null;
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
            const access = await assertProjectActionAllowed(trx, tenant, user as IUserWithRoles, projectId, 'read');
            const redactions = access.redactedFields;

        // 1. Get all phases for this project
        const phases = await tenantScopedTable(trx, 'project_phases', tenant)
            .where('project_id', projectId)
            .orderBy('order_key');

        const phaseIds = phases.map((p: { phase_id: string }) => p.phase_id);

        // 2. Get all tasks across all phases (base fields)
        const tasks = phaseIds.length > 0
            ? await tenantScopedTable(trx, 'project_tasks', tenant)
                .whereIn('phase_id', phaseIds)
                .orderBy(['phase_id', 'order_key'])
            : [];

        const taskIds = tasks.map((t: { task_id: string }) => t.task_id);

        // 3. Get statuses using getProjectTaskStatuses (NOT getProjectStatuses)
        const { getProjectTaskStatuses } = await import('./projectActions');
        const statuses = await getProjectTaskStatuses(projectId);

        // 4. Parallel fetch related data (including dependencies)
        const [ticketLinksArray, taskResourcesArray, checklistItemsArray, tagsArray, predecessorDeps, successorDeps] = await Promise.all([
            taskIds.length > 0
                ? ProjectTaskModel.getTaskTicketLinksForTasks(trx, tenant, taskIds)
                : [],
            taskIds.length > 0
                ? ProjectTaskModel.getTaskResourcesForTasks(trx, tenant, taskIds)
                : [],
            taskIds.length > 0
                ? tenantScopedTable(trx, 'task_checklist_items', tenant)
                    .whereIn('task_id', taskIds)
                    .orderBy('order_number')
                : [],
            taskIds.length > 0
                ? findTagsByEntityIds(taskIds, 'project_task').catch((error) => {
                        console.error('Failed to load project task tags:', error);
                        return [];
                    })
                : [],
            // Fetch dependencies where task is the successor (predecessors of task)
            taskIds.length > 0
                ? projectTaskDependencyTaskQuery(trx, tenant, 'predecessor_task_id')
                    .whereIn('ptd.successor_task_id', taskIds)
                    .select('ptd.*', 'pt.task_name as predecessor_task_name', 'pt.wbs_code as predecessor_wbs_code', 'pt.task_type_key as predecessor_task_type_key')
                : [],
            // Fetch dependencies where task is the predecessor (successors of task)
            taskIds.length > 0
                ? projectTaskDependencyTaskQuery(trx, tenant, 'successor_task_id')
                    .whereIn('ptd.predecessor_task_id', taskIds)
                    .select('ptd.*', 'pt.task_name as successor_task_name', 'pt.wbs_code as successor_wbs_code', 'pt.task_type_key as successor_task_type_key')
                : []
        ]);
        const safeTagsArray = isTagActionError(tagsArray) ? [] : tagsArray;
        if (isTagActionError(tagsArray)) {
            console.warn('[getProjectTasksWithDetails] Failed to load task tags:', tagsArray);
        }

        const [safePredecessorDeps, safeSuccessorDeps] = await Promise.all([
            projectDependencyEndpointsForDisplay(trx, tenant, user as IUserWithRoles, predecessorDeps as Array<Record<string, any>>, 'predecessor', 'predecessor_task_name', 'predecessor_wbs_code', redactions),
            projectDependencyEndpointsForDisplay(trx, tenant, user as IUserWithRoles, successorDeps as Array<Record<string, any>>, 'successor', 'successor_task_name', 'successor_wbs_code', redactions),
        ]);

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
        const checklistItems = projectChecklistItemsByTask<ITaskChecklistItem>(checklistItemsArray, redactions);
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
        // Tags: findTagsByEntityIds returns ITag[] with tagged_id field
        for (const tag of safeTagsArray) {
            if (tag.tagged_id) {
                (taskTags[tag.tagged_id] ??= []).push(tag);
            }
        }

        // Process dependencies - group by task_id
        for (const dep of safePredecessorDeps) {
            const taskId = dep.successor_task_id;
            if (!taskDependencies[taskId]) {
                taskDependencies[taskId] = { predecessors: [], successors: [] };
            }
            taskDependencies[taskId].predecessors.push({
                ...dep,
                predecessor_task: {
                    task_id: dep.predecessor_task_id,
                    task_name: dep.predecessor_task_name,
                    wbs_code: dep.predecessor_wbs_code,
                    task_type_key: dep.predecessor_task_type_key
                }
            } as IProjectTaskDependency);
        }
        for (const dep of safeSuccessorDeps) {
            const taskId = dep.predecessor_task_id;
            if (!taskDependencies[taskId]) {
                taskDependencies[taskId] = { predecessors: [], successors: [] };
            }
            taskDependencies[taskId].successors.push({
                ...dep,
                successor_task: {
                    task_id: dep.successor_task_id,
                    task_name: dep.successor_task_name,
                    wbs_code: dep.successor_wbs_code,
                    task_type_key: dep.successor_task_type_key
                }
            } as IProjectTaskDependency);
        }

            return {
                phases: projectFamilyRows('phase', phases, redactions),
                tasks: projectFamilyRows('task', tasks, redactions),
                statuses,
                ticketLinks: projectTaskRelationByTask(ticketLinks, redactions, 'project_ticket_links'),
                taskResources: projectTaskRelationByTask(taskResources, redactions, 'task_resources'),
                checklistItems,
                taskTags: projectTaskRelationByTask(taskTags, redactions, 'tag_mappings'),
                taskDependencies,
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
            const access = await assertProjectActionAllowed(trx, tenant, user as IUserWithRoles, projectId, 'read');
            const redactions = access.redactedFields;

        // 1. Get all tasks across all phases for this project
        const phases = await tenantScopedTable(trx, 'project_phases', tenant)
            .where('project_id', projectId)
            .select('phase_id');
        const phaseIds = phases.map((p: { phase_id: string }) => p.phase_id);

        const tasks: IProjectTask[] = phaseIds.length > 0
            ? await tenantScopedTable(trx, 'project_tasks', tenant)
                .whereIn('phase_id', phaseIds)
                .orderBy(['phase_id', 'order_key'])
            : [];

        const taskIds = tasks.map(t => t.task_id);

        // 2. Parallel fetch auxiliary data
        const [taskResourcesArray, checklistItemsArray, tagsArray, predecessorDeps, successorDeps] = await Promise.all([
            taskIds.length > 0
                ? ProjectTaskModel.getTaskResourcesForTasks(trx, tenant, taskIds)
                : [],
            taskIds.length > 0
                ? tenantScopedTable(trx, 'task_checklist_items', tenant)
                    .whereIn('task_id', taskIds)
                    .orderBy('order_number')
                : [],
            taskIds.length > 0
                ? findTagsByEntityIds(taskIds, 'project_task').catch((error) => {
                        console.error('Failed to load project task tags:', error);
                        return [];
                    })
                : [],
            taskIds.length > 0
                ? projectTaskDependencyTaskQuery(trx, tenant, 'predecessor_task_id')
                    .whereIn('ptd.successor_task_id', taskIds)
                    .select('ptd.*', 'pt.task_name as predecessor_task_name', 'pt.wbs_code as predecessor_task_wbs_code', 'pt.task_type_key as predecessor_task_type_key')
                : [],
            taskIds.length > 0
                ? projectTaskDependencyTaskQuery(trx, tenant, 'successor_task_id')
                    .whereIn('ptd.predecessor_task_id', taskIds)
                    .select('ptd.*', 'pt.task_name as successor_task_name', 'pt.wbs_code as successor_task_wbs_code', 'pt.task_type_key as successor_task_type_key')
                : []
        ]);
        const safeTagsArray = isTagActionError(tagsArray) ? [] : tagsArray;
        if (isTagActionError(tagsArray)) {
            console.warn('[getProjectTasksByIds] Failed to load task tags:', tagsArray);
        }

        const [safePredecessorDeps, safeSuccessorDeps] = await Promise.all([
            projectDependencyEndpointsForDisplay(trx, tenant, user as IUserWithRoles, predecessorDeps as Array<Record<string, any>>, 'predecessor', 'predecessor_task_name', 'predecessor_task_wbs_code', redactions),
            projectDependencyEndpointsForDisplay(trx, tenant, user as IUserWithRoles, successorDeps as Array<Record<string, any>>, 'successor', 'successor_task_name', 'successor_task_wbs_code', redactions),
        ]);

        // 3. Convert arrays to maps keyed by task_id
        const taskResources: Record<string, any[]> = {};
        const checklistItems = projectChecklistItemsByTask<ITaskChecklistItem>(checklistItemsArray, redactions);
        const taskTags: Record<string, ITag[]> = {};
        const taskDependencies: Record<string, { predecessors: IProjectTaskDependency[]; successors: IProjectTaskDependency[] }> = {};

        for (const resource of taskResourcesArray) {
            if (resource.task_id) {
                (taskResources[resource.task_id] ??= []).push(resource);
            }
        }
        for (const tag of safeTagsArray) {
            if (tag.tagged_id) {
                (taskTags[tag.tagged_id] ??= []).push(tag);
            }
        }

        for (const dep of safePredecessorDeps) {
            const taskId = dep.successor_task_id;
            if (!taskDependencies[taskId]) {
                taskDependencies[taskId] = { predecessors: [], successors: [] };
            }
            taskDependencies[taskId].predecessors.push({
                ...dep,
                predecessor_task: {
                    task_id: dep.predecessor_task_id,
                    task_name: dep.predecessor_task_name,
                    wbs_code: dep.predecessor_task_wbs_code,
                    task_type_key: dep.predecessor_task_type_key
                }
            } as IProjectTaskDependency);
        }
        for (const dep of safeSuccessorDeps) {
            const taskId = dep.predecessor_task_id;
            if (!taskDependencies[taskId]) {
                taskDependencies[taskId] = { predecessors: [], successors: [] };
            }
            taskDependencies[taskId].successors.push({
                ...dep,
                successor_task: {
                    task_id: dep.successor_task_id,
                    task_name: dep.successor_task_name,
                    wbs_code: dep.successor_task_wbs_code,
                    task_type_key: dep.successor_task_type_key
                }
            } as IProjectTaskDependency);
        }

            return {
                tasks: projectFamilyRows('task', tasks, redactions),
                taskResources: projectTaskRelationByTask(taskResources, redactions, 'task_resources'),
                taskTags: projectTaskRelationByTask(taskTags, redactions, 'tag_mappings'),
                checklistItems,
                taskDependencies,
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

  const refusedTasks = new Map<string, string>();
  let appliedByEntity: Record<string, string[]> = {};
  try {
    const result = await withTransaction(knex, async (trx: Knex.Transaction) => {
      // The global project:update grant above isn't enough: a client can submit
      // task IDs from projects the caller can't read. Authorize each task's
      // project (resolved once per distinct project, not per task) the same way
      // every other task mutation here does, and drop tasks that fail.
      const readTaskOwners = async () => {
        const query = tenantScopedTable(trx, 'project_tasks as pt', tenant);
        tenantDb(trx, tenant).tenantJoin(query, 'project_phases as pp', 'pt.phase_id', 'pp.phase_id');
        const rows = await query
          .whereIn('pt.task_id', validIds)
          .select<Array<{ task_id: string; phase_id: string; project_id: string }>>('pt.task_id', 'pt.phase_id', 'pp.project_id');
        return new Map(rows.map((row) => [row.task_id, row]));
      };
      const initialOwners = await readTaskOwners();

      // Each check locks its project row, so take them in the order every other writer uses, not the order the
      // tasks were submitted in. One check per project keeps a denial from failing the other projects' tasks.
      const projectAllowed = new Map<string, boolean>();
      for (const projectId of [...new Set([...initialOwners.values()].map((owner) => owner.project_id.toLowerCase()))].sort()) {
        try {
          await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, [projectId], [
            { resource: 'project_tasks', fields: ['tags'] },
            // Hiding a tag's identity, text or record hides the relation; decided here so only this project fails.
            { resource: 'tag_mappings', fields: ['tags', 'mapping_id', 'tag_id', 'tag_text', 'tagged_id'] },
          ]);
          projectAllowed.set(projectId, true);
        } catch (error) {
          if (!isProjectAccessDenial(error)) throw error;
          projectAllowed.set(projectId, false);
        }
      }

      // A task can move or be deleted while the project locks are awaited, so ownership is read again under them.
      // A task that left its authorized project is refused even if this request also holds its new one.
      const currentOwners = await readTaskOwners();
      const owned: Array<{ taskId: string; phaseId: string; projectId: string }> = [];
      for (const taskId of validIds) {
        const initial = initialOwners.get(taskId);
        const current = currentOwners.get(taskId);
        if (!initial || !current || current.project_id !== initial.project_id) {
          refusedTasks.set(taskId, 'Task not found');
        } else if (!projectAllowed.get(current.project_id.toLowerCase())) {
          refusedTasks.set(taskId, 'Permission denied: Cannot update project tasks');
        } else {
          owned.push({ taskId, phaseId: current.phase_id, projectId: current.project_id });
        }
      }

      // Same order as lockTaskPhases and lockTaskInPhase, but a mismatch refuses that task, not the batch.
      const lockedPhases = new Set<string>();
      const phaseProjects = new Map(owned.map((owner) => [owner.phaseId, owner.projectId]));
      for (const [phaseId, projectId] of [...phaseProjects].sort(([a], [b]) => a.localeCompare(b))) {
        const phase = await tenantScopedTable(trx, 'project_phases', tenant)
          .where({ phase_id: phaseId, project_id: projectId })
          .forUpdate().first('phase_id');
        if (phase) lockedPhases.add(phaseId);
      }
      const lockedTasks = new Set<string>();
      for (const { taskId, phaseId } of [...owned].sort((a, b) => a.taskId.localeCompare(b.taskId))) {
        const task = lockedPhases.has(phaseId) && await tenantScopedTable(trx, 'project_tasks', tenant)
          .where({ task_id: taskId, phase_id: phaseId })
          .forUpdate().first('task_id');
        if (task) lockedTasks.add(taskId);
        else refusedTasks.set(taskId, 'Task not found');
      }
      const authorizedIds = owned.map((owner) => owner.taskId).filter((taskId) => lockedTasks.has(taskId));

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
    // The tag writer refuses a whole batch over one target it may not write. Faults reach the caller.
    if (!isProjectAccessDenial(error)) throw error;
    const message = 'Failed to add tags to tasks. Please refresh and try again.';
    // The whole batch shares one transaction, so a throw fails every valid task;
    // keep the not-found entries already collected above.
    return {
      updatedIds: [],
      failed: [...failed, ...validIds.map((taskId) => ({ taskId, message }))],
    };
  }

  for (const taskId of validIds) {
    const refusal = refusedTasks.get(taskId);
    if (refusal) {
      failed.push({ taskId, message: refusal });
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
