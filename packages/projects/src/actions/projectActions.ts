'use server';

import { deriveSearchIdentifierMatch } from '@alga-psa/shared/ticketClients/searchIdentifier';
import { isMspPrincipalUserType } from '@alga-psa/types';
import { Knex } from 'knex';
import ProjectModel from '../models/project';
import ProjectTaskModel from '../models/projectTask';
import type {
  IProject,
  IProjectPhase,
  IProjectStatusMapping,
  IProjectTask,
  IProjectTicketLink,
  IProjectTicketLinkWithDetails,
  IStandardStatus,
  IStatus,
  DeletionValidationResult,
  IUser,
  IUserWithRoles,
  ItemType,
  ProjectPhaseStatus,
  ProjectStatus,
  ProjectWithPhases,
} from '@alga-psa/types';
import { getAllUsers, findUserById } from '@alga-psa/user-composition/actions/userQueryActions';
// eslint-disable-next-line custom-rules/no-feature-to-feature-imports -- server action calling another server action; cannot use React context composition
import { getContactByContactNameId } from '@alga-psa/clients/actions/contact-actions/contactActions';
import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { validateArray, validateData } from '@alga-psa/validation';
import { createTenantKnex, tenantDb, withTransaction, registerAfterCommit } from '@alga-psa/db';
import { getClientLogoUrlsBatch } from '@alga-psa/formatting/avatarUtils';
import { publishEvent, publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import { createProjectSchema, updateProjectSchema, projectPhaseSchema, updateTaskSchema } from '../schemas/project.schemas';
import { OrderingService } from '../lib/orderingUtils';
import { regeneratePhaseOrderKeys } from '../services/projectOrderingService';
import { projectKanbanHiddenStatusesKey } from '../lib/kanbanPreferences';
import { SharedNumberingService } from '@shared/services/numberingService';
import {
  buildProjectBillingSchedulePayload,
  buildProjectMilestoneReadyPayload,
  buildProjectCreatedPayload,
  buildProjectStatusChangedPayload,
  buildProjectUpdatedPayload,
  buildProjectAssignedPayload,
  buildProjectClosedPayload,
} from '@alga-psa/workflow-streams';
import { deleteEntityWithValidation } from '@alga-psa/core/server';
import { deleteEntityTags, deleteEntitiesTags } from '@alga-psa/tags/lib/tagCleanup';
import { actionError, isActionMessageError, isActionPermissionError, permissionError } from '@alga-psa/ui/lib/errorHandling';
import type { ActionMessageError, ActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import type { ITag } from '@alga-psa/types';
import TagMapping from '@alga-psa/tags/models/tagMapping';
import { filterAuthorizedTicketIds } from './projectTaskActions';
import { applyTicketLinkRestriction } from '../lib/taskTicketMapping';
import { revalidatePath } from 'next/cache';
import { assertProjectActionAllowed, assertProjectCreateAllowed, assertProjectCreateFieldsAllowed, assertProjectReadAllowed, assertProjectCandidateAllowed, createProjectReadAuthorizer, decideProjectResponseProjection, readProjectRecord } from '../lib/projectReadAuthorization';
import { submittedProjectFields } from '../lib/projectCreateSubmittedFields';
import { resolveProjectDeletionEffects, type ProjectDeletionRoot } from '../lib/projectDeletionFootprint';
import { projectChecklistItemsByTask } from '../lib/projectChecklistProjection';
import { projectTaskRelationRows } from '../lib/projectTaskRelationProjection';
import { isProjectAccessDenial } from '../lib/projectAccessDenial';
import { resolveExternalDependencyProjectIds, resolveProjectDeletionScope } from '../lib/projectDeletionScope';
import { lockProjects, sortedIds } from '../lib/projectLocks';
import { assertProjectChildFieldsWritable, assertProjectFieldsWritable, authorizeAndProjectProjectRecords, authorizeProjectRecordsForDisplay, isProjectChildFieldRedacted, isWholeProjectRedacted, projectAuthorizedRecord, projectRecord, PROJECT_SEARCH_INDEX_TYPES, type ProjectReadDecision } from '../lib/projectReadProjection';
import { projectFamilyRow, projectFamilyRows } from '../lib/projectFamilyProjection';
import { canReadTaskComments, createSearchableTaskCommentRelation, canReadTaskCommentSources } from '../lib/taskComments/taskCommentAuthorization';
import { resolveResourceSurface } from '@alga-psa/authorization/recordCreateAuthorization';
import { isRecordFieldHidden, projectReadableRecord } from '@alga-psa/authorization/recordProjection';
import {
    createRecordProjectionPolicy,
    PROJECT_RECORD_SOURCE,
    PROJECT_PHASE_RECORD_SOURCE,
    PROJECT_TASK_RECORD_SOURCE,
    PROJECT_STATUS_MAPPING_SOURCE,
} from '@alga-psa/authorization/recordProjectionDescriptors';
import { countActiveStockClaims } from '@alga-psa/inventory/lib/staging';

type ProjectActionError = ActionMessageError | ActionPermissionError;

type ProjectScheduleAmountRow = {
    schedule_entry_id: string;
    amount: number | string | null;
    percentage: number | string | null;
    status: string;
    display_order: number;
    created_at: Date | string;
};

function computeProjectScheduleAmountsForNotification(
    totalPriceValue: number | string | null,
    entries: ProjectScheduleAmountRow[]
): Map<string, number> {
    const totalPrice = totalPriceValue == null ? null : Number(totalPriceValue);
    const result = new Map<string, number>();
    if (totalPrice == null) {
        for (const entry of entries) {
            result.set(entry.schedule_entry_id, entry.amount == null ? 0 : Number(entry.amount));
        }
        return result;
    }

    const percentageScale = 10_000n;
    const denominator = 100n * percentageScale;
    const activeEntries = entries.filter((entry) => entry.status !== 'canceled');
    const baseAmounts: number[] = [];
    let exactNumerator = 0n;
    for (const entry of activeEntries) {
        if (entry.amount != null) {
            const amount = Number(entry.amount);
            baseAmounts.push(amount);
            exactNumerator += BigInt(amount) * denominator;
            continue;
        }
        const scaledPercentage = BigInt(Math.round(Number(entry.percentage ?? 0) * Number(percentageScale)));
        const numerator = BigInt(totalPrice) * scaledPercentage;
        baseAmounts.push(Number((numerator + denominator / 2n) / denominator));
        exactNumerator += numerator;
    }
    if (baseAmounts.length > 0 && exactNumerator === BigInt(totalPrice) * denominator) {
        baseAmounts[baseAmounts.length - 1] = totalPrice
            - baseAmounts.slice(0, -1).reduce((sum, amount) => sum + amount, 0);
    }

    let activeIndex = 0;
    for (const entry of entries) {
        if (entry.status === 'canceled') {
            const amount = entry.amount != null
                ? Number(entry.amount)
                : Number((BigInt(totalPrice) * BigInt(Math.round(Number(entry.percentage ?? 0) * Number(percentageScale)))
                    + denominator / 2n) / denominator);
            result.set(entry.schedule_entry_id, amount);
        } else {
            result.set(entry.schedule_entry_id, baseAmounts[activeIndex++] ?? 0);
        }
    }
    return result;
}

export type ProjectUpdateResult = IProject & {
    deposit_reconciliation_needed?: boolean;
    products_moved_to_hold?: number;
    /** Set when the project was just closed with reserved or staged stock still claimed for it (C6). */
    active_staging_claims?: number;
};

const PROJECT_LIST_SEARCH_TSQUERY_UNSAFE_RE = /[^\p{L}\p{N}\s]+/gu;
const PROJECT_LIST_SEARCH_TYPES = PROJECT_SEARCH_INDEX_TYPES;

const EXPECTED_PROJECT_ACTION_ERROR_PREFIXES = [
    'No projects available with valid phases',
    'No projects found',
    'Phase not found',
    'Project not found',
    'Project phase not found',
    'Project task not found',
    'Project status not found',
];

function projectActionErrorFrom(error: unknown): ProjectActionError | null {
    if (isActionMessageError(error) || isActionPermissionError(error)) {
        return error as ProjectActionError;
    }

    const issues = (error as { issues?: unknown })?.issues;
    if (Array.isArray(issues) && issues.length > 0) {
        return actionError('Project validation failed. Please review the project details and try again.', 'projects:errors.project.validationFailed');
    }

    if (error instanceof Error) {
        if (error.message === 'Permission denied: Cannot read project') {
            return actionError('Project not found');
        }
        if (error.message.includes('Permission denied')) {
            return permissionError(error.message);
        }
        if (EXPECTED_PROJECT_ACTION_ERROR_PREFIXES.some((message) => error.message.startsWith(message))) {
            return actionError(error.message);
        }
        if (error.message.startsWith('Project ') && error.message.includes(' not found in tenant ')) {
            return actionError('Project not found', 'projects:errors.project.notFound');
        }
    }

    const dbError = error as { code?: string; column?: string };
    if (dbError?.code === '22P02') {
        return actionError('One of the selected project values is invalid. Please refresh and try again.', 'projects:errors.project.invalidValue');
    }
    if (dbError?.code === '23502') {
        return dbError.column
          ? actionError(
              `Missing required project field: ${dbError.column}.`,
              'projects:errors.project.missingFieldNamed',
              { field: dbError.column },
            )
          : actionError('Missing required project field.', 'projects:errors.project.missingField');
    }
    if (dbError?.code === '23503') {
        return actionError('One of the selected project records no longer exists. Please refresh and try again.', 'projects:errors.project.referenceMissing');
    }
    if (dbError?.code === '23505') {
        return actionError('This project change conflicts with an existing record. Please refresh and try again.', 'projects:errors.project.conflict');
    }
    if (dbError?.code === '23514') {
        return actionError('One of the project values is not allowed. Please review the form and try again.', 'projects:errors.project.notAllowed');
    }

    return null;
}

function projectDeleteErrorMessage(error: unknown): string {
    if (error instanceof Error) {
        if (error.message === 'Permission denied: Cannot read project') {
            return 'Project not found';
        }
        if (error.message.includes('Permission denied')) {
            return error.message;
        }
        if (error.message === 'Project not found' || error.message === PROJECT_DELETION_CHANGED) {
            return error.message;
        }
        if (error.message.includes('violates foreign key constraint')) {
            return 'Cannot delete project because it has associated records';
        }
        if (error.message.includes('connection') || error.message.includes('timeout')) {
            return 'Database connection issue. Please try again.';
        }
    }

    return 'Unable to delete project. Please refresh and try again.';
}

type DbConnection = Knex | Knex.Transaction;

function tenantScopedTable(
  conn: DbConnection,
  table: string,
  tenant: string,
): Knex.QueryBuilder {
  return tenantDb(conn, tenant).table(table);
}

function tenantScopedDerivedTableSql(
  facade: ReturnType<typeof tenantDb>,
  tableName: string,
  alias: string,
): { subquery: Knex.QueryBuilder; sql: string; bindings: Knex.RawBinding[] } {
  const subquery = facade
    .subquery(tableName)
    .select('*')
    .as(alias);
  const scoped = subquery.toSQL();

  return {
    subquery,
    sql: `(${scoped.sql}) ${alias}`,
    bindings: scoped.bindings as Knex.RawBinding[],
  };
}

function tenantJoinSubquerySql(
  facade: ReturnType<typeof tenantDb>,
  conn: DbConnection,
  subquery: Knex.QueryBuilder | Knex.Raw,
  left: string | Knex.Raw,
  right: string | Knex.Raw,
  options: Parameters<ReturnType<typeof tenantDb>['tenantJoinSubquery']>[4]
): { sql: string; bindings: Knex.RawBinding[] } {
  const fragmentSource = (conn as Knex)('__tenant_join_fragment__').select(conn.raw('1'));

  facade.tenantJoinSubquery(
    fragmentSource,
    subquery as unknown as Knex.QueryBuilder,
    left as unknown as string,
    right as unknown as string,
    options
  );

  const compiled = fragmentSource.toSQL();
  const marker = ' from "__tenant_join_fragment__" ';
  const markerIndex = compiled.sql.indexOf(marker);

  if (markerIndex < 0) {
    throw new Error('Tenant join subquery SQL fragment marker was not present in compiled SQL.');
  }

  return {
    sql: compiled.sql.slice(markerIndex + marker.length),
    bindings: compiled.bindings as Knex.RawBinding[],
  };
}

// A frame plus the raw resource and action does not translate, so the pairs the
// code actually uses each name their own whole sentence.
const PERMISSION_MESSAGE_KEYS: Record<string, string> = {
    'project:create': 'projects:errors.permissions.createProject',
    'project:read': 'projects:errors.permissions.readProject',
    'project:update': 'projects:errors.permissions.updateProject',
    'project:delete': 'projects:errors.permissions.deleteProject',
};

async function checkPermission(user: IUser, resource: string, action: string, knexConnection?: Knex | Knex.Transaction): Promise<ActionPermissionError | null> {
    try {
        const hasPermissionResult = await hasPermission(user, resource, action, knexConnection);
        if (!hasPermissionResult) {
            return permissionError(
                `Permission denied: Cannot ${action} ${resource}`,
                PERMISSION_MESSAGE_KEYS[`${resource}:${action}`],
            );
        }
        return null;
    } catch (error) {
        if (typeof error === 'string' && error.includes('Permission denied')) {
            return permissionError(error);
        }
        if (error instanceof Error && error.message.includes('Permission denied')) {
            return permissionError(error.message);
        }
        throw error;
    }
}

async function getContactFullNameByContactNameId(params: {
    knexOrTrx: Knex | Knex.Transaction;
    tenant: string;
    contactNameId: string;
}): Promise<string | null> {
    const row = await tenantScopedTable(params.knexOrTrx, 'contacts', params.tenant)
        .where({ contact_name_id: params.contactNameId })
        .first<{ full_name: string }>('full_name');
    return row?.full_name ?? null;
}

/** The projects the caller may read, each with the redaction set the kernel decided for it. */
async function decideAuthorizedProjects<T extends Partial<IProject>>(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  projects: T[]
): Promise<Array<{ project: T; redactedFields: string[] }>> {
  if (projects.length === 0) {
    return [];
  }

  const decide = await createProjectReadAuthorizer(trx, tenant, user, 'read');
  const decisions = await Promise.all(projects.map((project) => decide(project)));
  return projects.flatMap((project, index) =>
    decisions[index]?.allowed ? [{ project, redactedFields: decisions[index].redactedFields ?? [] }] : []
  );
}

/**
 * The projects the caller may read, each as the caller may see it: fields the decision redacts are omitted the
 * way the REST project endpoints omit them, and a project whose identity is redacted is dropped. Rows of a
 * caller without redactions are returned untouched.
 */
async function filterAuthorizedProjects<T extends Partial<IProject>>(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  projects: T[]
): Promise<T[]> {
  if (projects.length === 0) {
    return [];
  }

  const authorizeProjectRead = await createProjectReadAuthorizer(trx, tenant, user);
  return authorizeAndProjectProjectRecords<T>(projects, authorizeProjectRead);
}

/** Loads display fields only after the project is authorized and its lookup keys are projected. */
async function readProjectDetail(trx: Knex.Transaction, tenant: string, user: IUserWithRoles, projectId: string) {
    const { project, decision } = await readProjectRecord(trx, tenant, user, projectId);
    const showAssignedUser = !isRecordFieldHidden('project', 'assigned_user_name', decision.redactedFields);
    const { assigned_to, ...withoutAssignee } = project;
    const [enriched] = await ProjectModel.enrichDisplayData(trx, tenant, [showAssignedUser ? project : withoutAssignee]);
    const projected = projectAuthorizedRecord(enriched, decision);
    if (!projected) throw new Error('Permission denied: Cannot read project');
    const assignedUser = showAssignedUser && assigned_to ? await findUserById(assigned_to) || null : null;
    const contact = projected.contact_name ? { full_name: projected.contact_name } : undefined;
    return { project: projected, assignedUser, contact, projectRedactions: decision.redactedFields };
}

async function assertProjectMutationAllowed(
  conn: Knex | Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  projectId: string,
  action: 'update' | 'delete',
): Promise<ProjectReadDecision & IProject> {
  const { project, ...decision } = await assertProjectActionAllowed(conn, tenant, user, projectId, action);
  return { ...project, ...decision };
}

type ProjectDeletionWrite = { resource: string; fields?: readonly string[] };

async function resolveProjectDeletionFootprint(
  trx: Knex.Transaction,
  writes: readonly ProjectDeletionWrite[],
): Promise<ProjectDeletionWrite[]> {
  return Promise.all(writes.map(async ({ resource, fields }) => ({
    resource,
    fields: fields ?? Object.keys(await trx(resource).columnInfo()),
  })));
}

async function assertProjectDeletionAllowed(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  projectId: string,
  writes: readonly ProjectDeletionWrite[],
  includeProjectFields = false,
  databaseRoots: readonly ProjectDeletionRoot[] = [],
  externalDependencyProjectIds: readonly string[] = [],
): Promise<string[]> {
  const coarseUpdateDenied = await checkPermission(user, 'project', 'update', trx);
  if (coarseUpdateDenied) throw coarseUpdateDenied;

  const databaseEffects = await resolveProjectDeletionEffects(trx, tenant, databaseRoots);
  const externalDependencyProjects = new Set(externalDependencyProjectIds);
  const affectedProjectIds = new Set([
    projectId,
    ...databaseEffects.flatMap((effect) => effect.projectIds),
    ...externalDependencyProjects,
  ]);
  const baseFootprint = await resolveProjectDeletionFootprint(trx, writes);
  const externalDependencyFootprint = externalDependencyProjects.size
    ? await resolveProjectDeletionFootprint(trx, [{ resource: 'project_task_dependencies' }])
    : [];

  for (const affectedProjectId of [...affectedProjectIds].sort()) {
    const projectFields = includeProjectFields && affectedProjectId === projectId
      ? Object.keys(await trx('projects').columnInfo())
      : [];
    const deletionFootprint = [
      ...(affectedProjectId === projectId ? baseFootprint : []),
      ...(externalDependencyProjects.has(affectedProjectId) ? externalDependencyFootprint : []),
      ...databaseEffects
        .filter((effect) => effect.projectIds.includes(affectedProjectId))
        .map(({ resource, fields }) => ({ resource, fields })),
    ];

    const updateDecision = await assertProjectMutationAllowed(trx, tenant, user, affectedProjectId, 'update');
    if (projectFields.length > 0) {
      assertProjectFieldsWritable(updateDecision.redactedFields ?? [], projectFields);
    }
    for (const { resource, fields = [] } of deletionFootprint) {
      assertProjectChildFieldsWritable(updateDecision.redactedFields ?? [], resource, fields, { cascade: true });
    }
  }
  return [...affectedProjectIds];
}

const PROJECT_DELETION_WRITES: readonly ProjectDeletionWrite[] = [
  { resource: 'project_phases' },
  { resource: 'project_tasks' },
  { resource: 'project_task_dependencies' },
  { resource: 'task_checklist_items' },
  { resource: 'task_resources' },
  { resource: 'project_task_comments' },
  { resource: 'project_task_comment_reactions' },
  { resource: 'project_ticket_links' },
  { resource: 'project_status_mappings' },
  { resource: 'project_staging_lines' },
  { resource: 'staging_containers' },
  { resource: 'staging_container_members' },
  { resource: 'tag_mappings' },
  { resource: 'tag_definitions' },
  { resource: 'email_reply_tokens' },
  { resource: 'user_preferences' },
  { resource: 'stock_units', fields: ['status', 'allocated_staging_line_id', 'updated_at'] },
  { resource: 'stock_levels', fields: ['quantity_on_hand', 'reserved_quantity', 'held_quantity', 'updated_at'] },
];

const PHASE_DELETION_WRITES: readonly ProjectDeletionWrite[] = [
  { resource: 'project_phases' },
  { resource: 'project_tasks' },
  { resource: 'project_task_dependencies' },
  { resource: 'task_checklist_items' },
  { resource: 'task_resources' },
  { resource: 'project_task_comments' },
  { resource: 'project_task_comment_reactions' },
  { resource: 'tag_mappings' },
  { resource: 'project_staging_lines', fields: ['task_id', 'status', 'released_at', 'released_by', 'updated_at'] },
  { resource: 'staging_containers', fields: ['task_id', 'status', 'sealed_at', 'sealed_by', 'updated_at'] },
  { resource: 'staging_container_members' },
  { resource: 'stock_units', fields: ['status', 'allocated_staging_line_id', 'updated_at'] },
  { resource: 'stock_levels', fields: ['quantity_on_hand', 'reserved_quantity', 'held_quantity', 'updated_at'] },
];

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

async function resolveProjectIdsForStatus(
  trx: Knex.Transaction,
  tenant: string,
  statusId: string
): Promise<string[]> {
  const rows = await tenantScopedTable(trx, 'project_status_mappings', tenant)
    .where({ status_id: statusId })
    .select<{ project_id: string }[]>('project_id');

  return Array.from(new Set(rows.map((row) => row.project_id)));
}

/** Every project that deleting the status writes to: those that map it and those its foreign keys reach. */
async function resolveStatusDeletionProjectIds(
  trx: Knex.Transaction,
  tenant: string,
  statusId: string,
  projectId: string,
): Promise<string[]> {
  const mapped = await resolveProjectIdsForStatus(trx, tenant, statusId);
  const effects = await resolveProjectDeletionEffects(trx, tenant, [
    { table: 'statuses', keyColumn: 'status_id', ids: [statusId], projectId },
  ]);
  return [...mapped, ...effects.flatMap((effect) => effect.projectIds)];
}

/**
 * Call once the projects are locked, never before. Locking the status row holds off new mappings, which take a key
 * share on it, so the projects resolved next are the ones the write will reach.
 */
async function lockStatus(trx: Knex.Transaction, tenant: string, statusId: string): Promise<void> {
  await tenantScopedTable(trx, 'statuses', tenant).where({ status_id: statusId }).forUpdate().first('status_id');
}

/** A project that started using the status while the locks were awaited was never authorized: write nothing. */
function assertStatusProjectsLocked(currentProjectIds: readonly string[], lockedProjectIds: readonly string[]): void {
  const locked = new Set(sortedIds(lockedProjectIds));
  if (sortedIds(currentProjectIds).some((id) => !locked.has(id))) {
    throw new Error('Project status is not associated with the supplied project');
  }
}

/**
 * What the project screen must not offer the signed-in user, decided on the server from the same seat authority that
 * enforces it: the project columns its reads leave out and the operations (service catalog, materials, billing,
 * management) it closes. Empty for everyone no resolver governs, so the MSP screen is the native one. The page reads
 * it once and hands it to the screen as data; a control that is merely disabled is not enough.
 */
export const getProjectSurfaceAccess = withAuth(async (user, { tenant }): Promise<{ closedFields: string[]; closedOperations: string[] }> => {
    const { knex } = await createTenantKnex();
    return resolveResourceSurface(knex, { tenant, user, resourceType: 'project' });
});

export const getProjects = withAuth(async (user, { tenant }): Promise<IProject[] | ActionPermissionError> => {
    try {
        const { knex } = await createTenantKnex();

        const denied = await checkPermission(user, 'project', 'read', knex);
        if (denied) return denied;

        const projects = await withTransaction(knex, async (trx: Knex.Transaction) => {
            const rows = await ProjectModel.getAllRecords(trx, tenant, true);
            const authorize = await createProjectReadAuthorizer(trx, tenant, user as IUserWithRoles);
            return authorizeProjectRecordsForDisplay<IProject>(rows, authorize, (projected) => ProjectModel.enrichDisplayData(trx, tenant, projected));
        });

        return await withClientLogos(withAssignedUsers(projects), tenant);
    } catch (error) {
        console.error('Error fetching projects:', error);
        throw error;
    }
});

/**
 * Folds the manager columns ProjectModel joins in (`assigned_to_first_name`,
 * `assigned_to_last_name`) into `assigned_user`, the shape the list renders.
 * Shared by the full list and the by-id loader so both paths produce one row shape.
 */
function withAssignedUsers(projects: IProject[]): IProject[] {
    return projects.map((project): IProject => {
        if (project.assigned_to && (project as any).assigned_to_first_name) {
            return {
                ...project,
                assigned_user: {
                    user_id: project.assigned_to,
                    first_name: (project as any).assigned_to_first_name,
                    last_name: (project as any).assigned_to_last_name,
                } as any
            };
        }
        return project;
    });
}

/**
 * Attaches `client_logo_url` for the distinct clients on these rows with one batched lookup,
 * so the list never needs the whole client table just to draw logos.
 */
async function withClientLogos(projects: IProject[], tenant: string): Promise<IProject[]> {
    const clientIds = Array.from(new Set(projects.map((p) => p.client_id).filter(Boolean)));
    if (clientIds.length === 0) return projects;
    const logoUrlsMap = await getClientLogoUrlsBatch(clientIds, tenant);
    return projects.map((project) => ({
        ...project,
        client_logo_url: logoUrlsMap.get(project.client_id) ?? null,
    }));
}

function uniqueProjectIds(projectIds: string[]): string[] {
    return Array.from(new Set(projectIds.filter((id) => typeof id === 'string' && id.length > 0)));
}

/**
 * The subset of `projectIds` this caller may read, in the order given. The
 * Projects list is filtered in the browser, so a caller that already holds the
 * chip-filtered ids (smart search) hands them back here to be re-authorized
 * through the same per-row kernel decision `getProjects` applies.
 */
export const authorizeProjectIds = withAuth(async (
  user,
  { tenant },
  projectIds: string[]
): Promise<string[] | ActionPermissionError> => {
    const decided = await decideProjectIds(user as IUserWithRoles, tenant, projectIds);
    return Array.isArray(decided) ? decided.map((entry) => entry.projectId) : decided;
});

export interface AuthorizedProjectId {
    projectId: string;
    /** Fields this caller may not see for the project; empty when nothing is hidden. */
    redactedFields: string[];
}

/**
 * `authorizeProjectIds` that also carries each project's redaction set, for callers that forward project
 * data somewhere other than the Projects list (smart search) and must mask it the way the list does.
 */
export const authorizeProjectIdsWithRedactions = withAuth(async (
  user,
  { tenant },
  projectIds: string[]
): Promise<AuthorizedProjectId[] | ActionPermissionError> => decideProjectIds(user as IUserWithRoles, tenant, projectIds));

async function decideProjectIds(
    user: IUserWithRoles,
    tenant: string,
    projectIds: string[]
): Promise<AuthorizedProjectId[] | ActionPermissionError> {
    const { knex } = await createTenantKnex();
    const denied = await checkPermission(user, 'project', 'read', knex);
    if (denied) return denied;

    const requestedIds = uniqueProjectIds(projectIds);
    if (requestedIds.length === 0) {
        return [];
    }

    return withTransaction(knex, async (trx: Knex.Transaction) => {
        const rows = await tenantScopedTable(trx, 'projects', tenant)
            .whereIn('project_id', requestedIds)
            .select<IProject[]>('project_id', 'assigned_to', 'client_id');
        const authorized = await decideAuthorizedProjects(trx, tenant, user, rows);
        const byId = new Map(authorized.map((entry) => [entry.project.project_id, entry.redactedFields] as const));
        return requestedIds.flatMap((projectId) =>
            byId.has(projectId) ? [{ projectId, redactedFields: byId.get(projectId) ?? [] }] : []
        );
    });
}

export interface ProjectListRowsWithMetadata {
    projects: IProject[];
    metadata: {
        projectTags: Record<string, ITag[]>;
    };
}

/**
 * List rows for an explicit set of project ids, in the order the ids were
 * given, through the same joins, authorization, and manager folding as
 * `getProjects`, plus the projects' tags. A caller that already knows which
 * projects it wants (smart search hydrating a scored batch) renders them with
 * identical columns. Projects the caller cannot read are omitted.
 */
export const loadProjectListItemsByIds = withAuth(async (
  user,
  { tenant },
  projectIds: string[],
  callerRedactions?: Record<string, string[]>
): Promise<ProjectListRowsWithMetadata | ActionPermissionError> => {
    const { knex } = await createTenantKnex();
    const denied = await checkPermission(user, 'project', 'read', knex);
    if (denied) return denied;

    const requestedIds = uniqueProjectIds(projectIds);
    if (requestedIds.length === 0) {
        return { projects: [], metadata: { projectTags: {} } };
    }

    return withTransaction(knex, async (trx: Knex.Transaction) => {
        const rows = await ProjectModel.getByIdsRecords(trx, tenant, requestedIds);
        const authorize = await createProjectReadAuthorizer(trx, tenant, user as IUserWithRoles);
        const authorizeWithHints = async (project: Partial<IProject>) => {
            const decision = await authorize(project);
            const hints = project.project_id ? callerRedactions?.[project.project_id] ?? [] : [];
            return hints.length === 0
                ? decision
                : { ...decision, redactedFields: Array.from(new Set([...(decision.redactedFields ?? []), ...hints])) };
        };
        const authorized = await authorizeProjectRecordsForDisplay<IProject>(rows, authorizeWithHints, (projected) => ProjectModel.enrichDisplayData(trx, tenant, projected));
        const byId = new Map(authorized.map((project) => [project.project_id, project] as const));
        const ordered = requestedIds
            .map((projectId) => byId.get(projectId))
            .filter((project): project is IProject => Boolean(project));

        const projectTags: Record<string, ITag[]> = {};
        if (ordered.length > 0) {
            const tagRows = await TagMapping.getByEntities(trx, tenant, ordered.map((project) => project.project_id), 'project');
            for (const tag of tagRows) {
                const list = projectTags[tag.tagged_id] ?? (projectTags[tag.tagged_id] = []);
                list.push({
                    tag_id: tag.mapping_id,
                    tenant,
                    board_id: tag.board_id || undefined,
                    tag_text: tag.tag_text,
                    tagged_id: tag.tagged_id,
                    tagged_type: tag.tagged_type,
                    background_color: tag.background_color,
                    text_color: tag.text_color,
                });
            }
        }

        return { projects: await withClientLogos(withAssignedUsers(ordered), tenant), metadata: { projectTags } };
    });
});

function buildProjectListSearchPrefixTsquery(raw: string): string | null {
  const tokens = raw
    .toLowerCase()
    .replace(PROJECT_LIST_SEARCH_TSQUERY_UNSAFE_RE, ' ')
    .split(/\s+/)
    .map((token) => token.trim())
    .filter((token) => token.length > 0);

  if (tokens.length === 0) {
    return null;
  }

  return tokens.map((token) => `${token}:*`).join(' & ');
}

export const searchProjectListIds = withAuth(async (
  user,
  { tenant },
  query: string
): Promise<string[]> => {
  const rawSearch = query.replace(/\s+/g, ' ').trim();
  if (!rawSearch) {
    return [];
  }

  const { knex } = await createTenantKnex();
  const denied = await checkPermission(user, 'project', 'read', knex);
  if (denied) {
    return [];
  }

  const prefixTsquery = buildProjectListSearchPrefixTsquery(rawSearch);
  const { exact: identifier, prefix: identifierPrefix, isFullNumber } = deriveSearchIdentifierMatch(rawSearch);
  const isInternalUser = isMspPrincipalUserType(user.user_type);
  const clientScopePredicate = isInternalUser
    ? 'TRUE'
    : user.clientId
      ? '(si.client_scope_id IS NULL OR si.client_scope_id = ?::uuid)'
      : 'si.client_scope_id IS NULL';
  const clientScopeBindings = isInternalUser || !user.clientId ? [] : [user.clientId];

  return await withTransaction(knex, async (trx: Knex.Transaction) => {
    const canReadComments = await canReadTaskComments(trx, user as IUserWithRoles);
    const searchTypes = PROJECT_LIST_SEARCH_TYPES.filter(type => type !== 'project_task_comment' || canReadComments);
    const scopedDb = tenantDb(trx, tenant);
    const searchIndex = tenantScopedDerivedTableSql(scopedDb, 'app_search_index', 'si');
    const projects = tenantScopedDerivedTableSql(scopedDb, 'projects', 'p');
    const projectTasks = tenantScopedDerivedTableSql(scopedDb, 'project_tasks', 'pt');
    const projectPhases = tenantScopedDerivedTableSql(scopedDb, 'project_phases', 'ph');
    const indexedTasks = tenantScopedDerivedTableSql(scopedDb, 'project_tasks', 'indexed_task');
    const indexedPhases = tenantScopedDerivedTableSql(scopedDb, 'project_phases', 'indexed_phase');
    const projectTaskCommentJoin = tenantJoinSubquerySql(
      scopedDb,
      trx,
      projectTasks.subquery,
      'pt.task_id',
      trx.raw('??::uuid', ['si.parent_id']),
      {
        type: 'left',
        rootTenantColumn: 'si.tenant',
        joinedTenantColumn: 'pt.tenant',
        on: (join) => {
          join.andOn('si.object_type', '=', trx.raw("'project_task_comment'"));
        },
      }
    );
    const projectPhaseJoin = tenantJoinSubquerySql(
      scopedDb,
      trx,
      projectPhases.subquery,
      'ph.phase_id',
      'pt.phase_id',
      {
        type: 'left',
        rootTenantColumn: 'pt.tenant',
        joinedTenantColumn: 'ph.tenant',
      }
    );

    // For ordinary positive searches, indexed text limits the candidate projects. Exclusions
    // can match after hidden words are removed, and phrases can match when removing a field
    // brings visible words together. Evaluate both against the projected vector below.
    const candidateQuery = await trx.raw<{ rows: Array<{ project_id: string }> }>(`
      WITH q AS (
        SELECT parsed_query.*,
          (position('!' in parsed_query.tsq::text) > 0 OR position('<' in parsed_query.tsq::text) > 0) AS requires_projected_vector
        FROM (
          SELECT websearch_to_tsquery('english', ?) AS tsq,
            CASE WHEN ?::text IS NULL THEN NULL ELSE to_tsquery('english', ?::text) END AS prefix_tsq,
            ?::text AS raw, ?::text AS identifier
        ) parsed_query
      )
      SELECT DISTINCT CASE
        WHEN si.object_type = 'project' THEN si.object_id::text
        WHEN si.object_type IN ('project_phase', 'project_task') THEN si.parent_id
        WHEN si.object_type = 'project_task_comment' THEN ph.project_id::text
      END AS project_id
      FROM ${searchIndex.sql}
      CROSS JOIN q
      ${projectTaskCommentJoin.sql}
      ${projectPhaseJoin.sql}
      WHERE si.object_type = ANY(?::text[])
        AND (si.required_permission IS NULL OR si.required_permission = ANY(?::text[]))
        AND (cardinality(si.visible_to_user_ids) = 0 OR si.visible_to_user_ids && ARRAY[?]::uuid[])
        AND (si.is_internal_only = false OR ?::boolean = true)
        AND (si.is_private = false OR si.visible_to_user_ids && ARRAY[?]::uuid[])
        AND ${clientScopePredicate}
        AND (
          q.requires_projected_vector
          OR si.search_vector @@ q.tsq
          OR (q.prefix_tsq IS NOT NULL AND si.search_vector @@ q.prefix_tsq)
          OR si.title ILIKE '%' || q.raw || '%'
          OR coalesce(si.subtitle, '') ILIKE '%' || q.raw || '%'
          OR si.title % q.raw
          OR coalesce(si.subtitle, '') % q.raw
          OR (q.identifier IS NOT NULL AND (
            lower(coalesce(si.metadata->>'identifier', '')) = q.identifier
            OR lower(coalesce(si.metadata->>'identifier', '')) LIKE q.identifier || '%'
          ))
          OR (q.identifier IS NOT NULL AND si.object_type = 'project' AND si.object_id::uuid IN (
            SELECT p.project_id FROM ${projects.sql}
            WHERE lower(coalesce(p.project_number, '')) = q.identifier
              OR lower(coalesce(p.project_number, '')) LIKE q.identifier || '%'
          ))
        )
    `, [
      rawSearch, prefixTsquery, prefixTsquery, rawSearch, identifier,
      ...searchIndex.bindings,
      ...projectTaskCommentJoin.bindings,
      ...projectPhaseJoin.bindings,
      searchTypes, ['project:read'], user.user_id, isInternalUser, user.user_id,
      ...clientScopeBindings,
      ...projects.bindings,
    ]);
    const candidateProjectIds = [...new Set(candidateQuery.rows.map((row) => row.project_id).filter((id): id is string => Boolean(id)))];
    if (candidateProjectIds.length === 0) return [];

    const candidateProjects = await tenantScopedTable(trx, 'projects', tenant)
      .whereIn('project_id', candidateProjectIds)
      .select<IProject[]>('project_id', 'assigned_to', 'client_id');
    const authorizeProjectRead = await createProjectReadAuthorizer(trx, tenant, user as IUserWithRoles);
    const decisions = await Promise.all(candidateProjects.map((project) => authorizeProjectRead(project)));
    // Field readability depends on the redaction set. Reuse that projection across projects
    // with the same result while keeping each project's authorization decision independent.
    const projectionsByRedaction = new Map<string, {
      ids: string[];
      policy: ReturnType<typeof createRecordProjectionPolicy>;
    }>();
    candidateProjects.forEach((project, index) => {
      const decision = decisions[index];
      if (!decision?.allowed || !project.project_id) return;
      const redactions = decision.redactedFields ?? [];
      const key = JSON.stringify(redactions);
      let projection = projectionsByRedaction.get(key);
      if (!projection) {
        projection = {
          ids: [],
          policy: createRecordProjectionPolicy(redactions, PROJECT_RECORD_SOURCE),
        };
        projectionsByRedaction.set(key, projection);
      }
      projection.ids.push(project.project_id);
    });
    const projections = [...projectionsByRedaction.values()]
      .filter(({ policy }) => policy.readable('project_id', PROJECT_RECORD_SOURCE));
    const allowedProjectIds = projections.flatMap(({ ids }) => ids);
    if (allowedProjectIds.length === 0) return [];
    const hiddenIds = (field: string, source = PROJECT_RECORD_SOURCE) =>
      projections.flatMap(({ ids, policy }) => policy.readable(field, source) ? [] : ids);
    const hiddenProjectNumberIds = hiddenIds('project_number');
    const hiddenTaskIds = hiddenIds('task_id', PROJECT_TASK_RECORD_SOURCE);
    const commentProjectIds = canReadComments ? projections.flatMap(({ ids, policy }) =>
      canReadTaskCommentSources(policy) ? ids : [],
    ) : [];
    const commentRelation = await createSearchableTaskCommentRelation(trx, tenant, user as IUserWithRoles, commentProjectIds);
    const commentSql = commentRelation?.query.toSQL();
    const projectedSearchTypes = commentSql ? searchTypes : searchTypes.filter(type => type !== 'project_task_comment');
    const commentJoin = commentSql ? `LEFT JOIN (${commentSql.sql}) visible_comment
      ON si.object_type = 'project_task_comment' AND visible_comment.tenant = si.tenant
      AND visible_comment.task_comment_id = si.object_id::uuid
      AND visible_comment.task_id = pt.task_id AND visible_comment.project_id = p.project_id` : '';
    // Prune direct index owners before loading source rows. Comment ownership follows the live task and phase.
    const indexedProjectId = `CASE si.object_type
      WHEN 'project' THEN si.object_id::uuid
      WHEN 'project_phase' THEN si.parent_id::uuid
      WHEN 'project_task' THEN si.parent_id::uuid
    END`;
    const projectIdExpression = `CASE WHEN si.object_type = 'project_task_comment'
      THEN ph.project_id ELSE ${indexedProjectId}
    END`;
    const visibleText = (sql: string, field: string, source = PROJECT_RECORD_SOURCE) => ({
      sql: `CASE WHEN p.project_id = ANY(?::uuid[]) THEN NULL ELSE ${sql} END`,
      bindings: [hiddenIds(field, source)],
    });
    const projectTitle = visibleText('p.project_name', 'project_name');
    const clientName = visibleText('c.client_name', 'client_name');
    const projectNumber = visibleText('p.project_number', 'project_number');
    const phaseTitle = visibleText('indexed_phase.phase_name', 'phase_name', PROJECT_PHASE_RECORD_SOURCE);
    const taskTitle = visibleText('indexed_task.task_name', 'task_name', PROJECT_TASK_RECORD_SOURCE);
    const commentTitle = visibleText('pt.task_name', 'task_name', PROJECT_TASK_RECORD_SOURCE);
    const projectBody = visibleText('p.description', 'description');
    const phaseBody = visibleText('indexed_phase.description', 'description', PROJECT_PHASE_RECORD_SOURCE);
    const taskBody = visibleText('indexed_task.description', 'description', PROJECT_TASK_RECORD_SOURCE);
    const clients = tenantScopedDerivedTableSql(scopedDb, 'clients', 'c');
    const searchQuerySql = `
        WITH q AS (
          SELECT
            websearch_to_tsquery('english', ?) AS tsq,
            CASE WHEN ?::text IS NULL THEN NULL ELSE to_tsquery('english', ?::text) END AS prefix_tsq,
            ?::text AS raw,
            ?::text AS identifier,
            ?::text AS identifier_prefix,
            ?::boolean AS fuzzy_enabled
        ),
        searchable AS (
          SELECT
            si.*,
            p.project_id AS owning_project_id,
            p.project_number AS project_number,
            CASE si.object_type
              WHEN 'project' THEN ${projectTitle.sql}
              WHEN 'project_phase' THEN ${phaseTitle.sql}
              WHEN 'project_task' THEN ${taskTitle.sql}
              ELSE ${commentTitle.sql}
            END AS effective_title,
            CASE WHEN si.object_type = 'project'
              THEN concat_ws(' | ', nullif(trim(${clientName.sql}), ''), nullif(trim(${projectNumber.sql}), ''))
              ELSE ${projectTitle.sql}
            END AS effective_subtitle,
            CASE si.object_type
              WHEN 'project' THEN ${projectBody.sql}
              WHEN 'project_phase' THEN ${phaseBody.sql}
              WHEN 'project_task' THEN ${taskBody.sql}
              ELSE si.body
            END AS effective_body
          FROM ${searchIndex.sql}
          LEFT JOIN ${indexedTasks.sql} ON indexed_task.tenant = si.tenant
            AND si.object_type = 'project_task' AND indexed_task.task_id = si.object_id::uuid
          LEFT JOIN ${indexedPhases.sql} ON indexed_phase.tenant = si.tenant
            AND si.object_type = 'project_phase' AND indexed_phase.phase_id = si.object_id::uuid
          ${projectTaskCommentJoin.sql}
          ${projectPhaseJoin.sql}
          JOIN ${projects.sql} ON p.tenant = si.tenant AND p.project_id = ${projectIdExpression}
          ${commentJoin}
          LEFT JOIN ${clients.sql} ON c.tenant = p.tenant AND c.client_id = p.client_id
          WHERE (si.object_type = 'project_task_comment' OR ${indexedProjectId} = ANY(?::uuid[]))
            AND NOT (si.object_type = 'project_phase' AND p.project_id = ANY(?::uuid[]))
            AND NOT (si.object_type = 'project_task' AND p.project_id = ANY(?::uuid[]))
            ${commentSql ? "AND (si.object_type <> 'project_task_comment' OR visible_comment.task_comment_id IS NOT NULL)" : ''}
        ),
        searchable_with_vector AS (
          SELECT
            searchable.*,
            setweight(public.process_large_lexemes(COALESCE(effective_title, '')), 'A')
              || setweight(public.process_large_lexemes(COALESCE(effective_subtitle, '')), 'B')
              || setweight(public.process_large_lexemes(COALESCE(effective_body, '')), 'C') AS effective_search_vector
          FROM searchable
        ),
        matched AS (
          SELECT DISTINCT
            si.owning_project_id::text AS project_id,
            si.object_type = 'project_task_comment' AS from_comment
          FROM searchable_with_vector si
          CROSS JOIN q
          WHERE si.owning_project_id = ANY(?::uuid[])
            AND si.object_type = ANY(?::text[])
            AND (si.required_permission IS NULL OR si.required_permission = ANY(?::text[]))
            AND (cardinality(si.visible_to_user_ids) = 0 OR si.visible_to_user_ids && ARRAY[?]::uuid[])
            AND (si.is_internal_only = false OR ?::boolean = true)
            AND (si.is_private = false OR si.visible_to_user_ids && ARRAY[?]::uuid[])
            AND ${clientScopePredicate}
            AND (
              si.effective_search_vector @@ q.tsq
              OR (
                -- Fallbacks cannot enforce explicit phrase order or exclusions.
                position('"' in q.raw) = 0 AND position('!' in q.tsq::text) = 0
                AND (
                  (q.prefix_tsq IS NOT NULL AND si.effective_search_vector @@ q.prefix_tsq)
                  OR si.effective_title ILIKE '%' || q.raw || '%'
                  OR coalesce(si.effective_subtitle, '') ILIKE '%' || q.raw || '%'
                  OR (q.fuzzy_enabled AND si.effective_title % q.raw)
                  OR (q.fuzzy_enabled AND coalesce(si.effective_subtitle, '') % q.raw)
                  OR (
                    q.identifier IS NOT NULL
                    AND si.owning_project_id <> ALL(?::uuid[])
                    AND lower(coalesce(si.project_number, '')) = q.identifier
                  )
                  OR (
                    q.identifier_prefix IS NOT NULL
                    AND si.owning_project_id <> ALL(?::uuid[])
                    AND lower(coalesce(si.project_number, '')) LIKE q.identifier_prefix || '%'
                  )
                )
              )
            )
        )
        SELECT project_id, from_comment
        FROM matched
        WHERE project_id IS NOT NULL
      `;
    const searchQueryBindings = [
      rawSearch,
      prefixTsquery,
      prefixTsquery,
      rawSearch,
      identifier,
      identifierPrefix,
      !isFullNumber,
      ...projectTitle.bindings,
      ...phaseTitle.bindings,
      ...taskTitle.bindings,
      ...commentTitle.bindings,
      ...clientName.bindings,
      ...projectNumber.bindings,
      ...projectTitle.bindings,
      ...projectBody.bindings,
      ...phaseBody.bindings,
      ...taskBody.bindings,
      ...searchIndex.bindings,
      ...indexedTasks.bindings,
      ...indexedPhases.bindings,
      ...projectTaskCommentJoin.bindings,
      ...projectPhaseJoin.bindings,
      ...projects.bindings,
      ...(commentSql?.bindings ?? []),
      ...clients.bindings,
      allowedProjectIds,
      hiddenIds('phase_id', PROJECT_PHASE_RECORD_SOURCE),
      hiddenTaskIds,
      allowedProjectIds,
      projectedSearchTypes,
      ['project:read'],
      user.user_id,
      isInternalUser,
      user.user_id,
      ...clientScopeBindings,
      hiddenProjectNumberIds,
      hiddenProjectNumberIds,
    ];
    const result = await trx.raw<{ rows: Array<{ project_id: string; from_comment: boolean }> }>(searchQuerySql, searchQueryBindings);
    const commentsCurrent = await commentRelation?.isCurrent();
    return [...new Set(result.rows
      .filter(row => !row.from_comment || commentsCurrent)
      .map(row => row.project_id))];
  });
});

/**
 * Lightweight action that returns all projects with their phases attached.
 * Used by filter pickers that need to display projects + phases as a tree,
 * but don't need the full project details (statuses, users, etc.)
 */
export const getProjectsWithPhases = withAuth(async (
  user,
  { tenant }
): Promise<ProjectWithPhases[] | ActionPermissionError> => {
  try {
    const { knex } = await createTenantKnex();

    const denied = await checkPermission(user, 'project', 'read', knex);
    if (denied) return denied;

    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      const db = tenantDb(trx, tenant);
      const statusMappingsQuery = tenantScopedTable(trx, 'project_status_mappings as psm', tenant);
      db.tenantJoin(statusMappingsQuery, 'standard_statuses as ss', 'psm.standard_status_id', 'ss.standard_status_id', { type: 'left' });
      db.tenantJoin(statusMappingsQuery, 'statuses as s', 'psm.status_id', 's.status_id', { type: 'left' });
      statusMappingsQuery
        .select(
          'psm.project_status_mapping_id as mapping_id',
          'psm.project_id',
          'psm.phase_id',
          trx.raw("COALESCE(psm.custom_name, s.name, ss.name) as name"),
          trx.raw("COALESCE(s.is_closed, ss.is_closed, false) as is_closed"),
          'psm.display_order'
        )
        .orderBy('psm.display_order');

      const [projects, phases, statusMappings] = await Promise.all([
        tenantScopedTable(trx, 'projects', tenant)
          .select('project_id', 'project_name', 'is_inactive', 'client_id', 'assigned_to')
          .orderBy('project_name'),
        tenantScopedTable(trx, 'project_phases', tenant)
          .select('phase_id', 'project_id', 'phase_name', 'wbs_code')
          .orderBy('wbs_code'),
        // Fetch all project status mappings with resolved names
        statusMappingsQuery,
      ]);

      // Group phases by project
      const phasesByProject = new Map<string, Array<{
        phase_id: string;
        phase_name: string;
        wbs_code: string;
        statuses: ProjectPhaseStatus[];
      }>>();

      // Group status mappings: key = "project_id:phase_id" (phase_id may be null for defaults)
      const statusesByScope = new Map<string, ProjectPhaseStatus[]>();
      for (const m of statusMappings) {
        const key = `${m.project_id}:${m.phase_id || '__default__'}`;
        const list = statusesByScope.get(key) || [];
        list.push({ mapping_id: m.mapping_id, name: m.name, is_closed: !!m.is_closed });
        statusesByScope.set(key, list);
      }

      for (const phase of phases) {
        const list = phasesByProject.get(phase.project_id) || [];
        // Phase-specific statuses, falling back to project defaults
        const phaseStatuses = statusesByScope.get(`${phase.project_id}:${phase.phase_id}`)
          || statusesByScope.get(`${phase.project_id}:__default__`)
          || [];
        list.push({
          phase_id: phase.phase_id,
          phase_name: phase.phase_name,
          wbs_code: phase.wbs_code,
          statuses: phaseStatuses,
        });
        phasesByProject.set(phase.project_id, list);
      }

      const authorizeProjectRead = await createProjectReadAuthorizer(trx, tenant, user as IUserWithRoles);
      const projectRows = projects as Array<Partial<IProject>>;
      const projectDecisions = await Promise.all(projectRows.map((project) => authorizeProjectRead(project)));
      const authorizedProjects = projectRows.flatMap((project, index) => {
        const decision = projectDecisions[index];
        if (!decision?.allowed) return [];
        const visible = projectReadableRecord('project', project, decision.redactedFields);
        return visible?.project_id ? [{ ...visible, project_id: visible.project_id, redactedFields: decision.redactedFields }] : [];
      });

      return authorizedProjects.map((p) => {
        const policy = createRecordProjectionPolicy(p.redactedFields, PROJECT_RECORD_SOURCE);
        return {
          project_id: p.project_id,
          project_name: p.project_name ?? '',
          is_inactive: p.is_inactive ?? false,
          phases: (phasesByProject.get(p.project_id) || []).flatMap((phase) => {
            const visible = policy.project(phase, PROJECT_PHASE_RECORD_SOURCE);
            if (!visible?.phase_id || visible.phase_name === undefined) return [];
            return [{
              phase_id: visible.phase_id,
              phase_name: visible.phase_name,
              wbs_code: visible.wbs_code ?? '',
              statuses: phase.statuses.flatMap(status => {
                const projected = policy.project(status, PROJECT_STATUS_MAPPING_SOURCE);
                return projected?.mapping_id && projected.name
                  ? [{ mapping_id: projected.mapping_id, name: projected.name, is_closed: projected.is_closed ?? false }]
                  : [];
              }),
            }];
          }),
        };
      });
    });
  } catch (error) {
    console.error('Error fetching projects with phases:', error);
    throw error;
  }
});

export const getProjectPhase = withAuth(async (user, { tenant }, phaseId: string): Promise<IProjectPhase | null> => {
    try {
        const { knex } = await createTenantKnex();
        const phase = await withTransaction(knex, async (trx: Knex.Transaction) => {
            if (!await hasPermission(user, 'project', 'read', trx)) {
                throw new Error('Permission denied: Cannot read project');
            }
            const projectId = await resolveProjectIdForPhase(trx, tenant, phaseId);
            if (!projectId) {
                return null;
            }
            const { decision } = await readProjectRecord(trx, tenant, user as IUserWithRoles, projectId);
            const found = await ProjectModel.getPhaseById(trx, tenant, phaseId);
            return found ? projectFamilyRow('phase', found, decision.redactedFields) : found;
        });
        return phase;
    } catch (error) {
        console.error('Error fetching project phase:', error);
        throw error;
    }
});

export const getProjectTreeData = withAuth(async (user, { tenant }, projectId?: string) => {
  try {
    const { knex } = await createTenantKnex();

    const denied = await checkPermission(user, 'project', 'read', knex);
    if (denied) return denied;

    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      // Tree reads remain available to read-only users, but the lazy default
      // mapping bootstrap is a write and requires the coarse project:update grant.
      const coarseUpdateDenied = await checkPermission(user, 'project', 'update', trx);
      const projects = projectId ?
        [await ProjectModel.getById(trx, tenant, projectId)] :
        await ProjectModel.getAll(trx, tenant, true);

      const validProjects = projects.filter((p): p is NonNullable<typeof p> => p !== null);
      const authorizeProjectRead = await createProjectReadAuthorizer(trx, tenant, user as IUserWithRoles);
      const projectDecisions = await Promise.all(validProjects.map((project) => authorizeProjectRead(project)));
      const authorizedProjects = validProjects.flatMap((originalProject, index) => {
        const readDecision = projectDecisions[index];
        const projectedProject = projectAuthorizedRecord(originalProject, readDecision);
        return projectedProject ? [{ originalProject, projectedProject, readDecision }] : [];
      });

      if (authorizedProjects.length === 0) {
        return [];
      }

      const authorizeProjectUpdate = await createProjectReadAuthorizer(trx, tenant, user as IUserWithRoles, 'update');

      const treeData = await Promise.all(authorizedProjects.map(async ({ originalProject, projectedProject, readDecision }): Promise<{
        label: string;
        value: string;
        type: 'project';
        children: {
          label: string;
          value: string;
          type: 'phase';
          children: {
            label: string;
            value: string;
            type: 'status';
          }[];
        }[];
      } | null> => {
        try {
          const projectId = originalProject.project_id;
          const [phases, statusMappings] = await Promise.all([
            ProjectModel.getPhases(trx, tenant, projectId),
            ProjectModel.getProjectStatusMappings(trx, tenant, projectId)
          ]);

          if (!statusMappings || statusMappings.length === 0) {
            const updateDecision = await authorizeProjectUpdate(originalProject);
            const canBootstrap = !coarseUpdateDenied && updateDecision.allowed && !isWholeProjectRedacted(updateDecision.redactedFields ?? []);
            if (canBootstrap) {
              try {
                const mappingFields = [
                  'project_status_mapping_id', 'tenant', 'project_id', 'phase_id', 'status_id',
                  'standard_status_id', 'is_standard', 'custom_name', 'display_order', 'is_visible',
                  'created_at', 'updated_at',
                ];
                for (const decision of [readDecision, updateDecision]) {
                  assertProjectChildFieldsWritable(decision.redactedFields ?? [], 'project_status_mappings', mappingFields);
                  assertProjectChildFieldsWritable(decision.redactedFields ?? [], 'statuses', ['name', 'is_closed']);
                  assertProjectChildFieldsWritable(decision.redactedFields ?? [], 'standard_statuses', ['name', 'is_closed']);
                }
                const standardStatuses = await ProjectModel.getStandardStatusesByType(trx, tenant, 'project_task');
                await Promise.all(standardStatuses.map((status): Promise<IProjectStatusMapping> =>
                  ProjectModel.addProjectStatusMapping(trx, tenant, projectId, {
                    standard_status_id: status.standard_status_id,
                    is_standard: true,
                    custom_name: null,
                    display_order: status.display_order,
                    is_visible: true,
                  })
                ));
              } catch (error) {
                if (!(error instanceof Error) || !error.message.includes('redacted project field')) throw error;
              }
            }
          }

          // Resolve effective statuses per phase (phase-specific overrides when present,
          // else project-level defaults) so the status IDs surfaced in the tree match the
          // IDs the kanban will render for each phase.
          const phaseStatuses = await Promise.all(
            phases.map((phase) =>
              resolvePhaseStatusesInternal(trx, tenant, projectId, phase.phase_id)
            )
          );

          const policy = createRecordProjectionPolicy(readDecision.redactedFields, PROJECT_RECORD_SOURCE);
          if (!policy.readable('project_id', PROJECT_RECORD_SOURCE)) return null;
          return {
            label: projectedProject.project_name ?? '',
            value: projectId,
            type: 'project' as const,
            children: phases.flatMap((phase, phaseIndex) => {
              const visible = policy.project(phase, PROJECT_PHASE_RECORD_SOURCE);
              if (!visible?.phase_id || visible.phase_name === undefined) return [];
              return [{
                label: visible.phase_name,
                value: visible.phase_id,
                type: 'phase' as const,
                children: phaseStatuses[phaseIndex].flatMap(status => {
                  const projected = policy.project({ ...status, name: status.custom_name || status.name }, PROJECT_STATUS_MAPPING_SOURCE);
                  const label = projected?.name;
                  return projected?.project_status_mapping_id && label
                    ? [{ label, value: projected.project_status_mapping_id, type: 'status' as const }]
                    : [];
                }),
              }];
            }),
          };
      } catch (error) {
        console.error(`Error processing project ${originalProject.project_id}:`, error);
        return null;
      }
    }));

      const validTreeData = treeData
        .filter((data): data is NonNullable<typeof data> =>
          data !== null &&
          data.children &&
          data.children.length > 0
        );

      if (validTreeData.length === 0) {
        return [];
      }

      return validTreeData;
    });
  } catch (error) {
    console.error('Error fetching project tree data:', error);
    throw error;
  }
});

function projectPhasePatch(phase: Partial<IProjectPhase>): Partial<IProjectPhase> {
    const fields = ['phase_name', 'description', 'start_date', 'end_date', 'status', 'order_number', 'order_key', 'service_id'] as const;
    return Object.fromEntries(fields.filter(field => phase[field] !== undefined).map(field => [field, phase[field]]));
}

export const updatePhase = withAuth(async (user, { tenant }, phaseId: string, phaseData: Partial<IProjectPhase>): Promise<IProjectPhase | ProjectActionError> => {
    try {
        // Skip validation in development mode since we're handling the types correctly
        const { knex } = await createTenantKnex();
        const denied = await checkPermission(user, 'project', 'update', knex);
        if (denied) return denied;

        const { projectId, updatedPhase } = await withTransaction(knex, async (trx: Knex.Transaction) => {
            const projectId = await resolveProjectIdForPhase(trx, tenant, phaseId);
            if (!projectId) {
                throw new Error('Project phase not found');
            }
            const phaseUpdate = projectPhasePatch(phaseData);
            if ('tenant' in phaseData || 'phase_id' in phaseData ||
                (phaseData.project_id !== undefined && phaseData.project_id !== projectId)) {
                throw new Error('Permission denied: Cannot change project phase ownership or identity');
            }
            if ('start_date' in phaseUpdate) {
                phaseUpdate.start_date = phaseData.start_date ? new Date(phaseData.start_date) : null;
            }
            if ('end_date' in phaseUpdate) {
                phaseUpdate.end_date = phaseData.end_date ? new Date(phaseData.end_date) : null;
            }
            const { redactedFields } = await assertProjectActionAllowed(trx, tenant, user as IUserWithRoles, projectId, 'update');
            assertProjectChildFieldsWritable(redactedFields, 'project_phases', [...Object.keys(phaseUpdate), 'updated_at']);

            const persistedPhase = await ProjectModel.updatePhase(trx, tenant, phaseId, phaseUpdate, projectId);
            return { projectId, updatedPhase: projectFamilyRow('phase', persistedPhase, redactedFields) };
        });

        await publishEvent({
            eventType: 'PROJECT_PHASE_UPDATED',
            payload: {
                tenantId: tenant,
                projectId,
                phaseId,
                userId: user.user_id,
                timestamp: new Date().toISOString(),
                changes: phaseData as Record<string, unknown>,
            }
        });

        return updatedPhase;
    } catch (error) {
        console.error('Error updating project phase:', error);
        const expected = projectActionErrorFrom(error);
        if (expected) {
            return expected;
        }
        throw error;
    }
});

/** Returns an expected refusal instead of throwing it: Next.js strips thrown messages in production builds. */
async function returningProjectActionErrors<T>(run: () => Promise<T>): Promise<T | ProjectActionError> {
    try {
        return await run();
    } catch (error) {
        const expected = projectActionErrorFrom(error);
        if (expected) return expected;
        throw error;
    }
}

/** A written phase as the caller may read it. Gates nothing: a phase whose identity is hidden answers with no fields. */
function writtenPhaseResponse(phase: IProjectPhase, redactedFields: readonly string[]): IProjectPhase {
    return (projectReadableRecord('phase', phase, redactedFields) ?? {}) as IProjectPhase;
}

export const markPhaseComplete = withAuth(async (
    user,
    { tenant },
    phaseId: string
): Promise<{
    phase: IProjectPhase;
    ready_entries: { entry_id: string; description: string }[];
} | ProjectActionError> => returningProjectActionErrors(async () => {
    const { knex } = await createTenantKnex();
    if (!await hasPermission(user, 'project', 'update', knex)) {
        throw new Error('Permission denied: Cannot update project');
    }

    const result = await withTransaction(knex, async (trx: Knex.Transaction) => {
        const projectId = await resolveProjectIdForPhase(trx, tenant, phaseId);
        if (!projectId) throw new Error('Project phase not found');
        const updateDecision = await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, projectId, 'update');
        assertProjectChildFieldsWritable(updateDecision.redactedFields, 'project_phases', ['completed_at', 'updated_at']);
        assertProjectChildFieldsWritable(updateDecision.redactedFields, 'project_billing_schedule_entries', ['status', 'ready_at', 'updated_at']);

        const completedAt = new Date().toISOString();
        const [updatedPhase] = await tenantScopedTable(trx, 'project_phases', tenant)
            .where({ phase_id: phaseId })
            .whereNull('completed_at')
            .update({ completed_at: completedAt, updated_at: completedAt })
            .returning('*') as IProjectPhase[];
        const phase = updatedPhase ?? await ProjectModel.getPhaseById(trx, tenant, phaseId);
        if (!phase) throw new Error('Project phase not found');

        // LEVERAGE: friction phase-readiness-invariant — projects duplicates the billing readiness transition because feature packages cannot depend on each other; move this invariant behind a horizontal project-billing boundary when that layer exists.
        // projects cannot depend on @alga-psa/billing without introducing a
        // feature-package dependency cycle, so readiness is evaluated here
        // with the same optimistic pending predicate as the billing service.
        const readyRows = await tenantScopedTable(trx, 'project_billing_schedule_entries', tenant)
            .where({
                phase_id: phaseId,
                trigger_type: 'phase',
                status: 'pending',
            })
            .update({
                status: 'ready',
                ready_at: completedAt,
                updated_at: completedAt,
            })
            .returning(['schedule_entry_id', 'config_id', 'description', 'requires_payment_before_work', 'display_order', 'created_at']) as Array<{
                schedule_entry_id: string;
                config_id: string;
                description: string;
                requires_payment_before_work: boolean;
                display_order: number;
                created_at: Date | string;
            }>;
        readyRows.sort((left, right) => left.display_order - right.display_order
            || String(left.created_at).localeCompare(String(right.created_at))
            || left.schedule_entry_id.localeCompare(right.schedule_entry_id));

        const configIds = Array.from(new Set((await tenantScopedTable(trx, 'project_billing_schedule_entries', tenant)
            .whereIn('schedule_entry_id', readyRows.map((entry) => entry.schedule_entry_id))
            .select('config_id') as Array<{ config_id: string }>).map((entry) => entry.config_id)));
        const computedAmountByEntryId = new Map<string, number>();
        for (const configId of configIds) {
            const config = await tenantScopedTable(trx, 'project_billing_configs', tenant)
                .where({ config_id: configId })
                .select('total_price')
                .first() as { total_price: number | string | null } | undefined;
            const entries = await tenantScopedTable(trx, 'project_billing_schedule_entries', tenant)
                .where({ config_id: configId })
                .select('schedule_entry_id', 'amount', 'percentage', 'status', 'display_order', 'created_at')
                .orderBy('display_order', 'asc')
                .orderBy('created_at', 'asc')
                .orderBy('schedule_entry_id', 'asc') as ProjectScheduleAmountRow[];
            for (const [entryId, amount] of computeProjectScheduleAmountsForNotification(config?.total_price ?? null, entries)) {
                computedAmountByEntryId.set(entryId, amount);
            }
        }

        const { redactedFields } = updateDecision;
        const hidesEntry = (field: string) =>
            isProjectChildFieldRedacted(redactedFields, 'project_billing_schedule_entries', field);
        return {
            phase: writtenPhaseResponse(phase, redactedFields),
            projectId,
            ready_entries: (hidesEntry('schedule_entry_id') ? [] : readyRows).map((entry) => ({
                entry_id: entry.schedule_entry_id,
                ...(hidesEntry('description') ? {} : { description: entry.description }),
            })) as { entry_id: string; description: string }[],
            ready_events: readyRows.map((entry) => ({
                entryId: entry.schedule_entry_id,
                configId: entry.config_id,
                description: entry.description,
                requiresPaymentBeforeWork: entry.requires_payment_before_work,
                computedAmount: computedAmountByEntryId.get(entry.schedule_entry_id) ?? 0,
            })),
        };
    });

    for (const entry of result.ready_events) {
        const ctx = { tenantId: tenant, actor: { actorType: 'USER' as const, actorUserId: user.user_id } };
        await publishWorkflowEvent({
            eventType: 'PROJECT_MILESTONE_READY',
            payload: buildProjectMilestoneReadyPayload({
                projectId: result.projectId,
                entryId: entry.entryId,
                description: entry.description,
                computedAmount: entry.computedAmount,
                trigger: 'phase',
            }),
            ctx,
        });
        await publishWorkflowEvent({
            eventType: 'PROJECT_BILLING_SCHEDULE_STATUS_CHANGED',
            payload: buildProjectBillingSchedulePayload({
                projectId: result.projectId,
                configId: entry.configId,
                entryId: entry.entryId,
                description: entry.description,
                status: 'ready',
                previousStatus: 'pending',
                requiresPaymentBeforeWork: entry.requiresPaymentBeforeWork,
                userId: user.user_id,
            }),
            ctx,
        });
    }

    revalidatePath(`/msp/projects/${result.projectId}`);
    return { phase: result.phase, ready_entries: result.ready_entries };
}));

export const reopenPhase = withAuth(async (
    user,
    { tenant },
    phaseId: string
): Promise<IProjectPhase | ProjectActionError> => returningProjectActionErrors(async () => {
    const { knex } = await createTenantKnex();
    if (!await hasPermission(user, 'project', 'update', knex)) {
        throw new Error('Permission denied: Cannot update project');
    }

    const result = await withTransaction(knex, async (trx: Knex.Transaction) => {
        const projectId = await resolveProjectIdForPhase(trx, tenant, phaseId);
        if (!projectId) throw new Error('Project phase not found');
        const updateDecision = await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, projectId, 'update');
        assertProjectChildFieldsWritable(updateDecision.redactedFields, 'project_phases', ['completed_at', 'updated_at']);
        assertProjectChildFieldsWritable(updateDecision.redactedFields, 'project_billing_schedule_entries', ['status', 'ready_at', 'updated_at']);

        const reopenedAt = new Date().toISOString();
        const [phase] = await tenantScopedTable(trx, 'project_phases', tenant)
            .where({ phase_id: phaseId })
            .update({ completed_at: null, updated_at: reopenedAt })
            .returning('*') as IProjectPhase[];
        if (!phase) throw new Error('Project phase not found');

        await tenantScopedTable(trx, 'project_billing_schedule_entries', tenant)
            .where({
                phase_id: phaseId,
                trigger_type: 'phase',
                status: 'ready',
            })
            .update({
                status: 'pending',
                ready_at: null,
                updated_at: reopenedAt,
            });
        return { phase: writtenPhaseResponse(phase, updateDecision.redactedFields), projectId };
    });

    revalidatePath(`/msp/projects/${result.projectId}`);
    return result.phase;
}));

export const deletePhase = withAuth(async (user, { tenant }, phaseId: string): Promise<void | ProjectActionError> => {
    try {
        const { knex } = await createTenantKnex();
        const denied = await checkPermission(user, 'project', 'delete', knex);
        if (denied) return denied;

        await withTransaction(knex, async (trx: Knex.Transaction) => {
            const projectId = await resolveProjectIdForPhase(trx, tenant, phaseId);
            if (!projectId) {
                throw new Error('Project phase not found');
            }
            const taskIds = await tenantScopedTable(trx, 'project_tasks', tenant)
                .where({ phase_id: phaseId })
                .pluck('task_id') as string[];
            const externalDependencyProjectIds = await resolveExternalDependencyProjectIds(trx, tenant, taskIds);
            const deletionRoots: ProjectDeletionRoot[] = [
                { table: 'project_phases', keyColumn: 'phase_id', ids: [phaseId], projectId },
                { table: 'project_tasks', keyColumn: 'task_id', ids: taskIds, projectId },
            ];
            const lockedProjectIds = new Set(await assertProjectDeletionAllowed(
                trx,
                tenant,
                user as IUserWithRoles,
                projectId,
                PHASE_DELETION_WRITES,
                false,
                deletionRoots,
                externalDependencyProjectIds,
            ));
            const phase = await tenantScopedTable(trx, 'project_phases', tenant)
                .where({ phase_id: phaseId, project_id: projectId }).forUpdate().first('phase_id');
            if (!phase) throw new Error('Project phase not found');
            // The phase and task locks hold off new rows that reference them, so the effects resolved next are final.
            const currentTaskIds = await tenantScopedTable(trx, 'project_tasks', tenant)
                .where({ phase_id: phaseId }).orderBy('task_id').forUpdate().pluck<string[]>('task_id');
            const currentEffects = await resolveProjectDeletionEffects(trx, tenant, deletionRoots);
            const currentExternalProjects = await resolveExternalDependencyProjectIds(trx, tenant, currentTaskIds);
            if (currentTaskIds.length !== taskIds.length || currentTaskIds.some(id => !taskIds.includes(id)) ||
                currentExternalProjects.some(id => !externalDependencyProjectIds.includes(id)) ||
                currentEffects.some(effect => effect.projectIds.some(id => !lockedProjectIds.has(id)))) {
                throw new Error('Project phase changed while resolving deletion');
            }
            await ProjectModel.deletePhase(trx, tenant, phaseId, { userId: user.user_id });
            // Queued after the deletes, so the phase is announced once its tasks are.
            registerAfterCommit(trx, () => publishEvent({
                eventType: 'PROJECT_PHASE_DELETED',
                payload: {
                    tenantId: tenant,
                    projectId,
                    phaseId,
                    userId: user.user_id,
                    timestamp: new Date().toISOString(),
                }
            }), 'PROJECT_PHASE_DELETED');
        });
    } catch (error) {
        console.error('Error deleting project phase:', error);
        const expected = projectActionErrorFrom(error);
        if (expected) {
            return expected;
        }
        throw error;
    }
});

export const addProjectPhase = withAuth(async (user, { tenant }, phaseData: Omit<IProjectPhase, 'phase_id' | 'created_at' | 'updated_at' | 'tenant'>): Promise<IProjectPhase | ProjectActionError> => {
    try {
        const validatedData = validateData(projectPhaseSchema.omit({
            phase_id: true,
            created_at: true,
            updated_at: true,
            tenant: true
        }), phaseData);

        // Get the project first to get its WBS code
        const { knex } = await createTenantKnex();

        const denied = await checkPermission(user, 'project', 'update', knex);
        if (denied) return denied;

        const createdPhase = await withTransaction(knex, async (trx: Knex.Transaction) => {
            const project = await ProjectModel.getById(trx, tenant, phaseData.project_id);
            if (!project) {
                throw new Error('Project not found');
            }
            const updateDecision = await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, project.project_id, 'update');
            assertProjectChildFieldsWritable(updateDecision.redactedFields, 'project_phases', [
                'phase_id', 'tenant', 'project_id', 'phase_name', 'description', 'start_date', 'end_date', 'status', 'order_number', 'wbs_code', 'service_id', 'order_key', 'created_at', 'updated_at',
            ]);

            const phases = await ProjectModel.getPhases(trx, tenant, phaseData.project_id);
            const nextOrderNumber = phases.length + 1;

            // Get next phase number
            const phaseNumbers = phases
                .map((phase):number => {
                    const parts = phase.wbs_code.split('.');
                    return parseInt(parts[parts.length - 1]);
                })
                .filter(num => !isNaN(num));

            const maxPhaseNumber = phaseNumbers.length > 0 ? Math.max(...phaseNumbers) : 0;
            const newWbsCode = `${project.wbs_code}.${maxPhaseNumber + 1}`;

            // Generate order key for the new phase
            const { generateKeyBetween } = await import('fractional-indexing');
            let orderKey: string;

            if (phases.length === 0) {
                // First phase
                orderKey = generateKeyBetween(null, null);
            } else {
                // Add after the last phase
                const sortedPhases = [...phases].sort((a, b) => {
                    if (a.order_key && b.order_key) {
                        return a.order_key < b.order_key ? -1 : a.order_key > b.order_key ? 1 : 0;
                    }
                    return 0;
                });
                const lastPhase = sortedPhases[sortedPhases.length - 1];
                orderKey = generateKeyBetween(lastPhase.order_key || null, null);
            }

            const phaseWithDefaults = {
                ...validatedData,
                order_number: nextOrderNumber,
                wbs_code: newWbsCode,
                order_key: orderKey,
            };

            return await ProjectModel.addPhase(trx, tenant, phaseWithDefaults as Omit<IProjectPhase, 'phase_id' | 'created_at' | 'updated_at' | 'tenant'>);
        });

        await publishEvent({
            eventType: 'PROJECT_PHASE_CREATED',
            payload: {
                tenantId: tenant,
                projectId: createdPhase.project_id,
                phaseId: createdPhase.phase_id,
                userId: user.user_id,
                timestamp: new Date().toISOString(),
            }
        });

        return createdPhase;
    } catch (error) {
        console.error('Error adding project phase:', error);
        const expected = projectActionErrorFrom(error);
        if (expected) {
            return expected;
        }
        throw error;
    }
});

export const reorderPhase = withAuth(async (user, { tenant }, phaseId: string, beforePhaseId?: string | null, afterPhaseId?: string | null): Promise<void | ProjectActionError> => {
    try {
    const { knex: db } = await createTenantKnex();

    const denied = await checkPermission(user, 'project', 'update', db);
    if (denied) return denied;

    await withTransaction(db, async (trx: Knex.Transaction) => {
        // Get the phase being moved
        const phase = await tenantScopedTable(trx, 'project_phases', tenant)
            .where({ phase_id: phaseId })
            .select('project_id')
            .first();

        if (!phase) {
            throw new Error('Phase not found');
        }
        const updateDecision = await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, phase.project_id, 'update');
        assertProjectChildFieldsWritable(updateDecision.redactedFields, 'project_phases', ['order_key', 'updated_at']);

        // Get order keys for positioning
        let beforeKey: string | null = null;
        let afterKey: string | null = null;

        if (beforePhaseId) {
            const beforePhase = await tenantScopedTable(trx, 'project_phases', tenant)
                .where({ phase_id: beforePhaseId })
                .select('order_key', 'project_id')
                .first();
            if (!beforePhase || beforePhase.project_id !== phase.project_id) {
                throw new Error('Phase reorder neighbour must belong to the same project');
            }
            beforeKey = beforePhase.order_key || null;
        }

        if (afterPhaseId) {
            const afterPhase = await tenantScopedTable(trx, 'project_phases', tenant)
                .where({ phase_id: afterPhaseId })
                .select('order_key', 'project_id')
                .first();
            if (!afterPhase || afterPhase.project_id !== phase.project_id) {
                throw new Error('Phase reorder neighbour must belong to the same project');
            }
            afterKey = afterPhase.order_key || null;
        }

        try {
            // Use OrderingService for key generation
            const newOrderKey = OrderingService.generateKeyForPosition(beforeKey, afterKey);

            await tenantScopedTable(trx, 'project_phases', tenant)
                .where({ phase_id: phaseId })
                .update({
                    order_key: newOrderKey,
                    updated_at: trx.fn.now()
                });

            console.log('Phase reordered successfully:', {
                phaseId,
                newOrderKey,
                beforeKey,
                afterKey
            });
        } catch (error) {
            console.error('Error generating order key for phase:', error);

            // Try to recover by regenerating all order keys for the project
            await regeneratePhaseOrderKeys(trx, tenant, phase.project_id);

            // Try again with fresh order keys
            const freshBeforePhase = beforePhaseId ? await tenantScopedTable(trx, 'project_phases', tenant)
                .where({ phase_id: beforePhaseId })
                .select('order_key')
                .first() : null;
            const freshAfterPhase = afterPhaseId ? await tenantScopedTable(trx, 'project_phases', tenant)
                .where({ phase_id: afterPhaseId })
                .select('order_key')
                .first() : null;

            const freshBeforeKey = freshBeforePhase?.order_key || null;
            const freshAfterKey = freshAfterPhase?.order_key || null;

            const newOrderKey = OrderingService.generateKeyForPosition(freshBeforeKey, freshAfterKey);

            await tenantScopedTable(trx, 'project_phases', tenant)
                .where({ phase_id: phaseId })
                .update({
                    order_key: newOrderKey,
                    updated_at: trx.fn.now()
                });

            console.log('Phase reordered successfully after recovery:', {
                phaseId,
                newOrderKey
            });
        }
    });
    } catch (error) {
        console.error('Error reordering project phase:', error);
        const expected = projectActionErrorFrom(error);
        if (expected) {
            return expected;
        }
        throw error;
    }
});

export const getProject = withAuth(async (user, { tenant }, projectId: string): Promise<IProject | null | ActionPermissionError> => {
    try {
        const { knex } = await createTenantKnex();
        const denied = await checkPermission(user, 'project', 'read', knex);
        if (denied) return denied;

        return await withTransaction(knex, async (trx: Knex.Transaction) => {
            const project = await ProjectModel.getByIdRecord(trx, tenant, projectId);
            if (!project) {
                return null;
            }

            const authorize = await createProjectReadAuthorizer(trx, tenant, user as IUserWithRoles);
            const enriched = await authorizeProjectRecordsForDisplay<IProject>([project], authorize, (projected) => ProjectModel.enrichDisplayData(trx, tenant, projected));
            return enriched[0] ?? null;
        });
    } catch (error) {
        console.error('Error fetching project:', error);
        throw error;
    }
});

// Internal function for getting statuses within transaction
async function getStandardProjectTaskStatusesInternal(trx: Knex.Transaction, tenant: string): Promise<IStandardStatus[]> {
    return await ProjectModel.getStandardStatusesByType(trx, tenant, 'project_task');
}

export const getProjectStatuses = withAuth(async (user, { tenant }): Promise<IStatus[] | ActionPermissionError> => {
  try {
    const { knex } = await createTenantKnex();
    const denied = await checkPermission(user, 'project', 'read', knex);
    if (denied) return denied;

    return await withTransaction(knex, async (trx: Knex.Transaction) => {
        return await ProjectModel.getStatusesByType(trx, tenant, 'project');
    });
  } catch (error) {
    console.error('Error fetching project statuses:', error);
    throw error;
  }
});

export const generateNextWbsCode = withAuth(async (user, { tenant }): Promise<string | ActionPermissionError> => {
    try {
        const { knex } = await createTenantKnex();
        const denied = await checkPermission(user, 'project', 'read', knex);
        if (denied) return denied;

        return await withTransaction(knex, async (trx: Knex.Transaction) => {
            return await ProjectModel.generateNextWbsCode(trx, tenant, '');
        });
    } catch (error) {
        console.error('Error generating WBS code:', error);
        throw error;
    }
});

export const createProject = withAuth(async (
  user,
  { tenant },
  projectData: Omit<IProject, 'project_id' | 'created_at' | 'updated_at' | 'wbs_code' | 'project_number'> & {
    assigned_to?: string | null;
    contact_name_id?: string | null;
  },
  selectedTaskStatusIds?: string[],
  options?: {
    /** Optional transaction to use - if provided, the project will be created within this transaction */
    trx?: Knex.Transaction;
    /** If true, skip publishing events (useful when called within another action's transaction) */
    skipEvents?: boolean;
  }
): Promise<IProject | ActionPermissionError | ActionMessageError> => {
    try {
        const { knex: permKnex } = await createTenantKnex();
        const denied = await checkPermission(user, 'project', 'create', permKnex);
        if (denied) return denied;

        // Get project statuses first
        const projectStatuses = await getProjectStatusesInternal(tenant, user);

        if (projectStatuses.length === 0) {
            return actionError('Project statuses are not configured. Add at least one project status before creating projects.', 'projects:errors.project.statusesNotConfigured');
        }

        const { knex } = await createTenantKnex();
        const externalTrx = options?.trx;

        // Try to get both standard statuses and regular statuses for backward compatibility
        const getStatuses = async (trx: Knex.Transaction) => {
            const standardStatuses = await ProjectModel.getStandardStatusesByType(trx, tenant, 'project_task').catch(() => []);
            const regularStatuses = await ProjectModel.getStatusesByType(trx, tenant, 'project_task').catch(() => []);
            return [standardStatuses, regularStatuses] as const;
        };

        const [standardTaskStatuses, projectTaskStatuses] = externalTrx
            ? await getStatuses(externalTrx)
            : await withTransaction(knex, getStatuses);

        // Prefer regular statuses (new system with colors/icons) over standard statuses (old system)
        const taskStatusesToUse = projectTaskStatuses.length > 0 ? projectTaskStatuses : standardTaskStatuses;

        console.log(`[createProject] Found ${projectTaskStatuses.length} custom statuses and ${standardTaskStatuses.length} standard statuses`);
        console.log(`[createProject] Using ${taskStatusesToUse.length} statuses, isStandard: ${projectTaskStatuses.length === 0}`);
        console.log(`[createProject] selectedTaskStatusIds:`, selectedTaskStatusIds);

        if (taskStatusesToUse.length === 0) {
            return actionError('Project task statuses are not configured. Add at least one task status before creating projects.', 'projects:errors.project.taskStatusesNotConfigured');
        }

        const validatedData = validateData(createProjectSchema, projectData);

        // Helper function for the actual project creation logic
        const createProjectInTransaction = async (trx: Knex.Transaction) => {
            // Permission already checked before transaction

            await assertProjectCreateAllowed(trx, tenant, user, {
                client_id: validatedData.client_id,
                assigned_to: validatedData.assigned_to,
            });

            // status_name and is_closed are derived from the stored status, never taken from the caller.
            const { tenant: _tenant, status_name: _statusName, is_closed: _isClosed, ...chosen } = validatedData;
            await assertProjectCreateFieldsAllowed(
                trx,
                tenant,
                user,
                validatedData,
                submittedProjectFields(chosen, { status: projectStatuses[0].status_id }),
            );

            // Generate project number
            const projectNumber = await SharedNumberingService.getNextNumber(
                'PROJECT',
                { knex: trx, tenant }
            );
            console.log(`[createProject] Generated project number: ${projectNumber}`);

            const wbsCode = await ProjectModel.generateNextWbsCode(trx, tenant, '');
            // Remove tenant field if present in validatedData
            const { tenant: _, ...safeValidatedData } = validatedData;
            // Use the status the user selected; fall back to first available status
            const selectedStatus = projectStatuses.find(s => s.status_id === safeValidatedData.status) ?? projectStatuses[0];
            const projectDataWithStatus = {
                ...safeValidatedData,
                status: selectedStatus.status_id,
                status_name: selectedStatus.name,
                is_closed: selectedStatus.is_closed,
                assigned_to: safeValidatedData.assigned_to || null,
                contact_name_id: safeValidatedData.contact_name_id || null,
                wbs_code: wbsCode,
                project_number: projectNumber
            };
            console.log('Project data with status:', projectDataWithStatus); // Debug log

            // Add debug logging before database insert
            console.log('Creating project with data:', projectDataWithStatus);

            const newProject = await ProjectModel.create(trx, tenant, {
                ...projectDataWithStatus,
                assigned_to: validatedData.assigned_to || null,
                contact_name_id: validatedData.contact_name_id || null
            } as Omit<IProject, 'project_id' | 'created_at' | 'updated_at' | 'tenant'>);

            // Create project status mappings - handle both standard and regular statuses
            const isUsingStandardStatuses = projectTaskStatuses.length === 0;

            console.log(`[createProject] isUsingStandardStatuses: ${isUsingStandardStatuses}`);

            // Filter and order statuses based on selection (if provided)
            let statusesToCreate: Array<IStandardStatus | IStatus>;

            if (selectedTaskStatusIds && selectedTaskStatusIds.length > 0) {
                // Create ordered list based on selectedTaskStatusIds array order
                statusesToCreate = selectedTaskStatusIds
                    .map(statusId => {
                        return taskStatusesToUse.find(status => {
                            const id = isUsingStandardStatuses
                                ? (status as IStandardStatus).standard_status_id
                                : (status as IStatus).status_id;
                            return id === statusId;
                        });
                    })
                    .filter((status): status is IStandardStatus | IStatus => status !== undefined);
            } else {
                // If no selection, use all statuses (backward compatibility)
                statusesToCreate = taskStatusesToUse;
            }

            console.log(`[createProject] Creating ${statusesToCreate.length} status mappings`);

            // Create mappings in the specified order
            for (let i = 0; i < statusesToCreate.length; i++) {
                const status = statusesToCreate[i];
                const displayOrder = i + 1; // Use index for display_order to maintain user's chosen order

                if (isUsingStandardStatuses) {
                    // Using standard_statuses table (backward compatibility)
                    await ProjectModel.addProjectStatusMapping(trx, tenant, newProject.project_id, {
                        standard_status_id: (status as IStandardStatus).standard_status_id,
                        is_standard: true,
                        custom_name: null,
                        display_order: displayOrder,
                        is_visible: true,
                    });
                } else {
                    // Using regular statuses table (new approach)
                    await ProjectModel.addProjectStatusMapping(trx, tenant, newProject.project_id, {
                        status_id: (status as IStatus).status_id,
                        is_standard: false,
                        custom_name: null, // Name comes from join with statuses table
                        display_order: displayOrder,
                        is_visible: true,
                    });
                }
            }

            // Fetch the full project details including contact and assigned user
            const project = await ProjectModel.getById(trx, tenant, newProject.project_id);
            if (!project) {
                throw new Error('Created project could not be reloaded after insert.');
            }
            if (!options?.skipEvents) {
                const createdAt = new Date();
                registerAfterCommit(trx, async () => {
                    await publishWorkflowEvent({
                        eventType: 'PROJECT_CREATED',
                        ctx: {
                            tenantId: tenant,
                            occurredAt: createdAt,
                            actor: { actorType: 'USER', actorUserId: user.user_id },
                        },
                        payload: buildProjectCreatedPayload({
                            projectId: project.project_id,
                            createdByUserId: user.user_id,
                            createdAt,
                        }),
                    });
                }, `PROJECT_CREATED tenant=${tenant} project=${project.project_id}`);
            }
            // Gates nothing: a caller who may create but not read the row gets no fields, and the row stays.
            const decision = await decideProjectResponseProjection(trx, tenant, user as IUserWithRoles, project);
            return (projectAuthorizedRecord(project, decision) ?? {}) as IProject;
        };

        // Execute using external transaction if provided, otherwise create a new one.
        // With an external transaction the event fires when that outer transaction commits.
        // LEVERAGE: pattern trx-threading — reads above (checkPermission, getProjectStatusesInternal)
        // still run on the pool rather than on externalTrx; no caller passes options.trx today.
        const fullProject = externalTrx
            ? await createProjectInTransaction(externalTrx)
            : await withTransaction(knex, createProjectInTransaction);

        return fullProject;
    } catch (error) {
        console.error('Error creating project:', error);
        if (error instanceof Error && error.message === 'Failed to fetch created project details') {
            return actionError('Project could not be created because its details could not be loaded. Please try again.', 'projects:errors.project.detailsUnavailableAfterCreate');
        }
        const expected = projectActionErrorFrom(error);
        if (expected) {
            return expected;
        }
        throw error;
    }
});

// Internal helper to get project statuses
async function getProjectStatusesInternal(tenant: string, user: IUser): Promise<IStatus[]> {
    const { knex } = await createTenantKnex();
    const hasRead = await hasPermission(user, 'project', 'read', knex);
    if (!hasRead) {
        throw new Error('Permission denied: Cannot read project');
    }
    return await withTransaction(knex, async (trx: Knex.Transaction) => {
        return await ProjectModel.getStatusesByType(trx, tenant, 'project');
    });
}

async function closeProjectBillingSchedule(
    trx: Knex.Transaction,
    tenant: string,
    projectId: string
): Promise<{ depositReconciliationNeeded: boolean; productsMovedToHold: number } | null> {
    const config = await tenantScopedTable(trx, 'project_billing_configs', tenant)
        .where({ project_id: projectId })
        .select('config_id', 'total_price')
        .first<{ config_id: string; total_price: string | number | null }>();
    if (!config) return null;

    const db = tenantDb(trx, tenant);
    const totalsQuery = tenantScopedTable(trx, 'project_billing_schedule_entries as entry', tenant);
    db.tenantJoin(
        totalsQuery,
        'invoice_charges as charge',
        'entry.invoice_charge_id',
        'charge.item_id',
        { type: 'left' }
    );
    const totals = await totalsQuery
        .where({
            'entry.config_id': config.config_id,
            'entry.status': 'invoiced',
        })
        .select(
            trx.raw(`COALESCE(SUM(
                CASE WHEN entry.entry_type = 'deposit' THEN
                    COALESCE(charge.total_price, entry.amount, ROUND((entry.percentage * ?) / 100), 0)
                ELSE 0 END
            ), 0) AS invoiced_deposits`, [Number(config.total_price ?? 0)]),
            trx.raw(`COALESCE(SUM(
                CASE WHEN entry.entry_type = 'milestone' THEN
                    COALESCE(charge.total_price, entry.amount, ROUND((entry.percentage * ?) / 100), 0)
                ELSE 0 END
            ), 0) AS invoiced_milestones`, [Number(config.total_price ?? 0)])
        )
        .first<{ invoiced_deposits: string | number; invoiced_milestones: string | number }>();

    const canceledAt = new Date().toISOString();
    let productsMovedToHold = 0;
    const entriesToCancel = await tenantScopedTable(trx, 'project_billing_schedule_entries', tenant)
        .where({ config_id: config.config_id })
        .whereIn('status', ['pending', 'ready', 'approved'])
        .select('schedule_entry_id') as Array<{ schedule_entry_id: string }>;
    if (entriesToCancel.length > 0) {
        productsMovedToHold = await tenantScopedTable(trx, 'project_materials', tenant)
            .where({ billing_destination: 'schedule_entry', is_billed: false })
            .whereIn('billing_schedule_entry_id', entriesToCancel.map((entry) => entry.schedule_entry_id))
            .update({
                billing_destination: 'on_hold',
                billing_schedule_entry_id: null,
                updated_at: canceledAt,
            });
    }
    await tenantScopedTable(trx, 'project_billing_schedule_entries', tenant)
        .where({ config_id: config.config_id })
        .whereIn('status', ['pending', 'ready', 'approved'])
        .update({ status: 'canceled', updated_at: canceledAt });

    return {
        depositReconciliationNeeded: Number(totals?.invoiced_deposits ?? 0) > Number(totals?.invoiced_milestones ?? 0),
        productsMovedToHold,
    };
}

export const updateProject = withAuth(async (user, { tenant }, projectId: string, projectData: Partial<IProject>): Promise<ProjectUpdateResult | ProjectActionError> => {
    try {
        // Remove tenant field if present in projectData
        const { tenant: tenantField, ...safeProjectData } = projectData;
        const validatedData = updateProjectSchema.parse(safeProjectData);

        const { knex } = await createTenantKnex();

        const denied = await checkPermission(user, 'project', 'update', knex);
        if (denied) return denied;

        const { beforeProject, updatedProject, responseDecision, billingCloseResult, activeStagingClaims } = await withTransaction(knex, async (trx: Knex.Transaction) => {
            const beforeProject = await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, projectId, 'update');
            assertProjectFieldsWritable(beforeProject.redactedFields, Object.keys(validatedData));
            const candidateDecision = await assertProjectCandidateAllowed(trx, tenant, {
                action: 'update', user, project: beforeProject, patch: validatedData,
            });
            if (candidateDecision) assertProjectFieldsWritable(candidateDecision.redactedFields, Object.keys(validatedData));
            let project = await ProjectModel.update(trx, tenant, projectId, validatedData);

            // If status was updated, fetch the status details
            if ('status' in safeProjectData && safeProjectData.status) {
                const status = await ProjectModel.getCustomStatus(trx, tenant, safeProjectData.status);
                if (status) {
                    project = await ProjectModel.update(trx, tenant, projectId, {
                        ...project,
                        status_name: status.name,
                        is_closed: status.is_closed
                    });
                }
            }
            const transitionedToClosed = beforeProject.is_closed !== true && project.is_closed === true;
            const billingCloseResult = transitionedToClosed
                ? await closeProjectBillingSchedule(trx, tenant, projectId)
                : undefined;
            // Stale reservations (C6): a project closing with stock still reserved or staged for it
            // keeps that stock away from everyone else; the editor offers to release it.
            const activeStagingClaims = transitionedToClosed
                ? await countActiveStockClaims(trx, tenant, projectId)
                : 0;
            const decision = await decideProjectResponseProjection(trx, tenant, user as IUserWithRoles, project);
            // The response hides what the updated row, the prior row or the candidate row redacts.
            const responseDecision = {
                ...decision,
                redactedFields: [...new Set([
                    ...(decision.redactedFields ?? []),
                    ...beforeProject.redactedFields,
                    ...(candidateDecision?.redactedFields ?? []),
                ])],
            };
            return { beforeProject, updatedProject: project, responseDecision, billingCloseResult, activeStagingClaims };
        });

        // If assigned_to was updated, fetch the full user details and publish event
        if ('assigned_to' in projectData && projectData.assigned_to !== updatedProject.assigned_to) {
            if (updatedProject.assigned_to) {
                const assignedUser = await findUserById(updatedProject.assigned_to);
                updatedProject.assigned_user = assignedUser || null;

                // Publish project assigned event only if assigned_to actually changed
                await publishWorkflowEvent({
                    eventType: 'PROJECT_ASSIGNED',
                    payload: buildProjectAssignedPayload({
                        projectId,
                        assignedToId: updatedProject.assigned_to,
                        assignedByUserId: user.user_id,
                    }),
                    ctx: {
                        tenantId: tenant,
                        actor: { actorType: 'USER', actorUserId: user.user_id },
                    },
                });
            } else {
                updatedProject.assigned_user = null;
            }
        }

        // If contact_name_id was updated, fetch the full contact details
        if ('contact_name_id' in projectData) {
            if (updatedProject.contact_name_id) {
                const fullName = await getContactFullNameByContactNameId({
                    knexOrTrx: knex,
                    tenant,
                    contactNameId: updatedProject.contact_name_id,
                });
                updatedProject.contact_name = fullName;
            } else {
                updatedProject.contact_name = null;
            }
        }

        const occurredAt = updatedProject.updated_at instanceof Date ? updatedProject.updated_at : new Date();
        const ctx = {
            tenantId: tenant,
            occurredAt,
            actor: { actorType: 'USER' as const, actorUserId: user.user_id },
        };

        if ('status' in validatedData && beforeProject.status !== updatedProject.status) {
            await publishWorkflowEvent({
                eventType: 'PROJECT_STATUS_CHANGED',
                ctx,
                payload: buildProjectStatusChangedPayload({
                    projectId,
                    previousStatus: beforeProject.status,
                    newStatus: updatedProject.status,
                    changedAt: occurredAt,
                }),
            });
        }

        await publishWorkflowEvent({
            eventType: 'PROJECT_UPDATED',
            ctx,
            payload: buildProjectUpdatedPayload({
                projectId,
                before: beforeProject as unknown as Record<string, unknown> & { project_id: string },
                after: updatedProject as unknown as Record<string, unknown> & { project_id: string },
                updatedFieldKeys: Object.keys(validatedData),
                updatedAt: occurredAt,
            }),
        });

        revalidatePath(`/msp/projects/${projectId}`);
        if (billingCloseResult !== undefined) {
            revalidatePath('/msp/billing');
        }
        const depositReconciliationNeeded = billingCloseResult?.depositReconciliationNeeded ?? false;
        const productsMovedToHold = billingCloseResult?.productsMovedToHold ?? 0;
        if (activeStagingClaims > 0) {
            Object.assign(updatedProject, { active_staging_claims: activeStagingClaims });
        }
        const response = projectAuthorizedRecord(updatedProject, responseDecision);
        if (!response) return actionError('Project not found');
        return billingCloseResult === undefined
            ? response
            : Object.assign(response, {
                deposit_reconciliation_needed: depositReconciliationNeeded,
                products_moved_to_hold: productsMovedToHold,
            });
    } catch (error) {
        console.error('Error updating project:', error);
        const expected = projectActionErrorFrom(error);
        if (expected) {
            return expected;
        }
        throw error;
    }
});

const PROJECT_DELETION_CHANGED = 'Project dependencies changed while resolving deletion. Please try again.';

export const deleteProject = withAuth(async (
    user,
    { tenant },
    requestedProjectId: string
): Promise<(DeletionValidationResult & { success: boolean; deleted?: boolean }) | ActionPermissionError> => {
    // IDs are compared and sorted against stored values, which are lowercase.
    const projectId = requestedProjectId.toLowerCase();
    try {
        const { knex } = await createTenantKnex();

        const denied = await checkPermission(user, 'project', 'delete', knex);
        if (denied) return denied;

        const authorizeDeletion = async (conn: Knex | Knex.Transaction) => {
            try {
                await assertProjectActionAllowed(conn, tenant, user as IUserWithRoles, projectId, 'delete');
            } catch (error) {
                if (!isProjectAccessDenial(error)) throw error;
                throw new Error('Project not found');
            }
        };
        // Unlocked, so a denied caller locks nothing.
        await authorizeDeletion(knex);

        // Every project the deletion writes to, locked in one sorted pass before the first locking check.
        let lockedProjectIds = new Set<string>();
        const assertProjectsLocked = (ids: readonly string[]) => {
            if (sortedIds(ids).some((id) => !lockedProjectIds.has(id))) {
                throw new Error(PROJECT_DELETION_CHANGED);
            }
        };
        const lockAndAuthorizeDeletion = async (trx: Knex.Transaction) => {
            const { projectIds } = await resolveProjectDeletionScope(trx, tenant, projectId);
            await lockProjects(trx, tenant, projectIds);
            lockedProjectIds = new Set(sortedIds(projectIds));
            await authorizeDeletion(trx);
            assertProjectsLocked((await resolveProjectDeletionScope(trx, tenant, projectId)).projectIds);
        };

        // withTransaction owns the commit, so each deleted task is announced after it and before the project.
        const result = await withTransaction(knex, (outer) => deleteEntityWithValidation('project', projectId, outer, tenant, async (trx, tenantId) => {
            await authorizeDeletion(trx);
            const { phaseIds, taskIds, externalDependencyProjectIds } = await resolveProjectDeletionScope(
                trx as Knex.Transaction,
                tenantId,
                projectId,
            );
            assertProjectsLocked(externalDependencyProjectIds);
            await assertProjectDeletionAllowed(
                trx as Knex.Transaction,
                tenantId,
                user as IUserWithRoles,
                projectId,
                PROJECT_DELETION_WRITES,
                true,
                [
                    { table: 'projects', keyColumn: 'project_id', ids: [projectId], projectId },
                    { table: 'project_phases', keyColumn: 'phase_id', ids: phaseIds, projectId },
                    { table: 'project_tasks', keyColumn: 'task_id', ids: taskIds, projectId },
                ],
            );
            for (const relatedProjectId of externalDependencyProjectIds) {
                await assertProjectDeletionAllowed(
                    trx as Knex.Transaction,
                    tenantId,
                    user as IUserWithRoles,
                    relatedProjectId,
                    [{ resource: 'project_task_dependencies' }],
                );
            }

            await deleteEntityTags(trx, projectId, 'project');

            if (taskIds.length > 0) {
                await deleteEntitiesTags(trx, taskIds, 'project_task');
            }

            // Clean up child records owned by the project
            await tenantScopedTable(trx as Knex.Transaction, 'project_ticket_links', tenantId).where({ project_id: projectId }).delete();
            await tenantScopedTable(trx as Knex.Transaction, 'email_reply_tokens', tenantId).where({ project_id: projectId }).delete();

            // Drop every user's per-project "hidden kanban columns" preference for
            // this project — those rows reference this project by setting name and
            // would otherwise be orphaned once the project is gone.
            await tenantScopedTable(trx as Knex.Transaction, 'user_preferences', tenantId)
                .where({ setting_name: projectKanbanHiddenStatusesKey(projectId) })
                .delete();

            await ProjectModel.delete(trx, tenantId, projectId, { userId: user.user_id });
        }, lockAndAuthorizeDeletion));

        const response = {
            ...result,
            success: result.deleted === true,
            deleted: result.deleted
        };

        if (response.success) {
            await publishEvent({
                eventType: 'PROJECT_DELETED',
                payload: {
                    tenantId: tenant,
                    projectId,
                    userId: user.user_id,
                    timestamp: new Date().toISOString(),
                }
            });
        }

        return response;
    } catch (error) {
        console.error('Error deleting project:', error);
        return {
            success: false,
            canDelete: false,
            code: 'VALIDATION_FAILED',
            message: projectDeleteErrorMessage(error),
            dependencies: [],
            alternatives: []
        };
    }
});

export const getProjectMetadata = withAuth(async (user, { tenant }, projectId: string): Promise<ProjectActionError | {
    project: IProject;
    phases: IProjectPhase[];
    statuses: ProjectStatus[];
    users: IUserWithRoles[];
    contact?: { full_name: string };
    assignedUser: IUserWithRoles | null;
}> => {
    try {
        const { knex } = await createTenantKnex();

        const denied = await checkPermission(user, 'project', 'read', knex);
        if (denied) return denied;

        return await withTransaction(knex, async (trx: Knex.Transaction) => {
            const { projectRedactions, ...detail } = await readProjectDetail(trx, tenant, user as IUserWithRoles, projectId);
            const [phases, statuses, users] = await Promise.all([
                ProjectModel.getPhases(trx, tenant, projectId),
                resolvePhaseStatusesInternal(trx, tenant, projectId),
                getAllUsers()
            ]);
            return { ...detail, phases: projectFamilyRows('phase', phases, projectRedactions), statuses, users };
        });
    } catch (error) {
        console.error('Error getting project metadata:', error);
        const expected = projectActionErrorFrom(error);
        if (expected) {
            return expected;
        }
        throw error;
    }
});

// Internal helper for getProjectTaskStatuses
// Internal function to get project task statuses within transaction
async function getProjectTaskStatusesInternal(
    trx: Knex.Transaction,
    tenant: string,
    projectId: string,
    user: IUser,
    phaseId?: string | null
): Promise<ProjectStatus[]> {
    if (!await hasPermission(user, 'project', 'read', trx)) {
        throw new Error('Permission denied: Cannot read project');
    }
    await assertProjectReadAllowed(trx, tenant, user as IUserWithRoles, projectId);
    return resolvePhaseStatusesInternal(trx, tenant, projectId, phaseId);
}

// Resolve the effective statuses for a single phase (or the project defaults
// when phaseId is null). The caller is responsible for having verified read
// permission on the project within `trx`, so this can be looped over many
// phases inside a single transaction without repeating the permission checks.
async function resolvePhaseStatusesInternal(
    trx: Knex.Transaction,
    tenant: string,
    projectId: string,
    phaseId?: string | null
): Promise<ProjectStatus[]> {
    const statusMappings = await ProjectModel.getEffectiveStatusMappings(trx, tenant, projectId, phaseId);
    if (!statusMappings || statusMappings.length === 0) {
        console.warn(`No status mappings found for project ${projectId}`);
        return [];
    }

    const { standardMap, customMap } = await fetchStatusesForMappings(trx, tenant, statusMappings);
    return mapStatusMappingsToStatuses(statusMappings, standardMap, customMap);
}

// Batch-fetch the standard and custom status rows referenced by a set of
// mappings in 2 queries (one per status table) instead of 1 per mapping.
async function fetchStatusesForMappings(
    trx: Knex.Transaction,
    tenant: string,
    mappings: IProjectStatusMapping[]
): Promise<{ standardMap: Map<string, IStandardStatus>; customMap: Map<string, IStatus> }> {
    // De-dupe ids: when multiple phases fall back to the same default mappings
    // the same status can appear many times across the merged mapping list.
    const standardIds = [...new Set(
        mappings.filter(m => m.is_standard && m.standard_status_id).map(m => m.standard_status_id!)
    )];
    const customIds = [...new Set(
        mappings.filter(m => !m.is_standard && m.status_id).map(m => m.status_id!)
    )];

    const [standardStatusRows, customStatusRows] = await Promise.all([
        standardIds.length > 0
            ? tenantDb(trx, tenant).table<IStandardStatus>('standard_statuses').whereIn('standard_status_id', standardIds)
            : [],
        customIds.length > 0
            ? tenantScopedTable(trx, 'statuses', tenant).whereIn('status_id', customIds)
            : []
    ]);

    return {
        standardMap: new Map((standardStatusRows as IStandardStatus[]).map(s => [s.standard_status_id, s])),
        customMap: new Map((customStatusRows as IStatus[]).map(s => [s.status_id, s])),
    };
}

// Transform status mappings into resolved ProjectStatus rows using pre-fetched
// status lookups. Pure (no I/O), so it can resolve many phases from one batch.
function mapStatusMappingsToStatuses(
    statusMappings: IProjectStatusMapping[],
    standardMap: Map<string, IStandardStatus>,
    customMap: Map<string, IStatus>
): ProjectStatus[] {
    const statuses = statusMappings.map((mapping: IProjectStatusMapping): ProjectStatus | null => {
        if (mapping.is_standard && mapping.standard_status_id) {
            const standardStatus = standardMap.get(mapping.standard_status_id);
            if (!standardStatus) {
                console.warn(`Standard status not found for mapping ${mapping.project_status_mapping_id}`);
                return null;
            }
            return {
                ...standardStatus,
                project_status_mapping_id: mapping.project_status_mapping_id,
                status_id: standardStatus.standard_status_id,
                phase_id: mapping.phase_id,
                custom_name: mapping.custom_name,
                display_order: mapping.display_order,
                is_visible: mapping.is_visible,
                is_standard: true,
                is_closed: standardStatus.is_closed
            } as ProjectStatus;
        } else if (mapping.status_id) {
            const customStatus = customMap.get(mapping.status_id);
            if (!customStatus) {
                console.warn(`Custom status not found for mapping ${mapping.project_status_mapping_id}`);
                return null;
            }
            return {
                ...customStatus,
                project_status_mapping_id: mapping.project_status_mapping_id,
                status_id: customStatus.status_id,
                phase_id: mapping.phase_id,
                custom_name: mapping.custom_name,
                display_order: mapping.display_order,
                is_visible: mapping.is_visible,
                is_standard: false,
                is_closed: customStatus.is_closed,
                color: customStatus.color,
                icon: customStatus.icon
            } as ProjectStatus;
        }
        console.warn(`Invalid status mapping ${mapping.project_status_mapping_id}: missing both standard_status_id and status_id`);
        return null;
    });

    return statuses.filter((status): status is ProjectStatus => status !== null);
}

export const getProjectDetails = withAuth(async (user, { tenant }, projectId: string): Promise<ProjectActionError | {
    project: IProject;
    phases: IProjectPhase[];
    tasks: IProjectTask[];
    ticketLinks: IProjectTicketLinkWithDetails[];
    statuses: ProjectStatus[];
    users: IUserWithRoles[];
    contact?: { full_name: string };
    assignedUser: IUserWithRoles | null;
}> => {
    try {
        const { knex } = await createTenantKnex();

        const denied = await checkPermission(user, 'project', 'read', knex);
        if (denied) return denied;

        return await withTransaction(knex, async (trx: Knex.Transaction) => {
            const { projectRedactions, ...detail } = await readProjectDetail(trx, tenant, user as IUserWithRoles, projectId);
            const [phases, rawTasks, checklistItemsMap, ticketLinksMap, taskResourcesMap, statuses, users] = await Promise.all([
                ProjectModel.getPhases(trx, tenant, projectId),
                ProjectTaskModel.getTasks(trx, tenant, projectId),
                ProjectTaskModel.getAllTaskChecklistItems(trx, tenant, projectId),
                ProjectTaskModel.getAllTaskTicketLinks(trx, tenant, projectId),
                ProjectTaskModel.getAllTaskResources(trx, tenant, projectId),
                resolvePhaseStatusesInternal(trx, tenant, projectId),
                getAllUsers()
            ]);

            const visibleChecklists = projectChecklistItemsByTask(Object.values(checklistItemsMap).flat(), projectRedactions);
            const tasks = rawTasks.map(task => ({
                ...task,
                checklist_items: visibleChecklists[task.task_id] || [],
                resources: projectTaskRelationRows(taskResourcesMap[task.task_id] || [], projectRedactions, 'task_resources')
            }));
            const ticketLinks = Object.values(ticketLinksMap).flat();
            const allowedTicketIds = await filterAuthorizedTicketIds(
                trx, tenant, user as IUserWithRoles, ticketLinks.map(link => link.ticket_id)
            );

            return {
                ...detail,
                phases: projectFamilyRows('phase', phases, projectRedactions),
                tasks: projectFamilyRows('task', tasks, projectRedactions),
                ticketLinks: projectTaskRelationRows(
                    ticketLinks.map(link => applyTicketLinkRestriction(link, allowedTicketIds)),
                    projectRedactions,
                    'project_ticket_links',
                ),
                statuses,
                users
            };
        });
    } catch (error) {
        console.error('Error fetching project details:', error);
        const expected = projectActionErrorFrom(error);
        if (expected) {
            return expected;
        }
        throw error;
    }
});

export const updateProjectStructure = withAuth(async (user, { tenant }, projectId: string, updates: { phases: Partial<IProjectPhase>[]; tasks: Partial<IProjectTask>[] }): Promise<void | ProjectActionError> => {
    try {
        const { knex } = await createTenantKnex();
        const denied = await checkPermission(user, 'project', 'update', knex);
        if (denied) return denied;

        await withTransaction(knex, async (trx: Knex.Transaction) => {
            const updateDecision = await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, projectId, 'update');
            const persistenceUpdates: { phases: Partial<IProjectPhase>[]; tasks: Partial<IProjectTask>[] } = { phases: [], tasks: [] };
            // Resolve task parents only after locking the project. Lock all
            // addressed phases before any task, regardless of payload order.
            const taskRefs = await tenantScopedTable(trx, 'project_tasks as pt', tenant)
                .join('project_phases as ph', function () {
                    this.on('ph.phase_id', '=', 'pt.phase_id').andOn('ph.tenant', '=', 'pt.tenant');
                })
                .where('ph.project_id', projectId)
                .whereIn('pt.task_id', updates.tasks.flatMap(task => task.task_id ? [task.task_id] : []))
                .select<{ task_id: string; phase_id: string }[]>('pt.task_id', 'pt.phase_id');
            const taskPhaseIds = new Map(taskRefs.map(task => [task.task_id, task.phase_id]));
            const phaseIds = new Set([
                ...updates.phases.flatMap(phase => phase.phase_id ? [phase.phase_id.toLowerCase()] : []),
                ...taskPhaseIds.values(),
            ]);
            const lockedPhaseIds = new Set(await tenantScopedTable(trx, 'project_phases', tenant)
                .where({ project_id: projectId })
                .whereIn('phase_id', [...phaseIds])
                .orderBy('phase_id')
                .forUpdate()
                .pluck<string[]>('phase_id'));
            if (lockedPhaseIds.size !== phaseIds.size) throw new Error('Project phase not found');

            const lockedTaskIds = new Set<string>();
            for (const [taskId, phaseId] of [...taskPhaseIds].sort(([a], [b]) => a.localeCompare(b))) {
                const task = await tenantScopedTable(trx, 'project_tasks', tenant)
                    .where({ task_id: taskId, phase_id: phaseId }).forUpdate().first('task_id');
                if (task) lockedTaskIds.add(taskId);
            }
            for (const phase of updates.phases) {
                if (!phase.phase_id) throw new Error('Phase ID is required for update');
                if ('tenant' in phase || ('project_id' in phase && phase.project_id !== projectId)) {
                    throw new Error('Permission denied: Cannot change project phase ownership');
                }
                const patch = projectPhasePatch(phase);
                assertProjectChildFieldsWritable(updateDecision.redactedFields, 'project_phases', [...Object.keys(patch), 'updated_at']);
                persistenceUpdates.phases.push({ ...patch, phase_id: phase.phase_id });
            }
            for (const task of updates.tasks) {
                if (!task.task_id) throw new Error('Task ID is required for update');
                if ('tenant' in task) {
                    throw new Error('Permission denied: Cannot change project task identity');
                }
                const taskId = task.task_id.toLowerCase();
                if (!lockedTaskIds.has(taskId)) throw new Error('Project task not found');
                if (task.phase_id !== undefined && (typeof task.phase_id !== 'string' ||
                    task.phase_id.toLowerCase() !== taskPhaseIds.get(taskId))) {
                    throw new Error('Permission denied: Cannot change project task ownership');
                }
                const patch = updateTaskSchema.omit({ phase_id: true, checklist_items: true }).parse(task);
                assertProjectChildFieldsWritable(updateDecision.redactedFields, 'project_tasks', [...Object.keys(patch), 'updated_at']);
                persistenceUpdates.tasks.push({ ...patch, order_key: patch.order_key ?? undefined, task_id: task.task_id });
            }
            await ProjectModel.updateStructure(trx, tenant, projectId, persistenceUpdates, { userId: user.user_id });
        });
    } catch (error) {
        console.error('Error updating project structure:', error);
        const expected = projectActionErrorFrom(error);
        if (expected) {
            return expected;
        }
        throw error;
    }
});

export const getProjectTaskStatuses = withAuth(async (
    user,
    { tenant },
    projectId: string,
    phaseId?: string | null
): Promise<ProjectStatus[]> => {
    try {
        const { knex } = await createTenantKnex();

        return await withTransaction(knex, async (trx: Knex.Transaction) => {
            await assertProjectReadAllowed(trx, tenant, user as IUserWithRoles, projectId);
            return await getProjectTaskStatusesInternal(trx, tenant, projectId, user, phaseId);
        });
    } catch (error) {
        console.error('Error fetching project statuses:', error);
        return [];
    }
});

/**
 * Resolve the effective status mappings for every phase in a project, keyed by
 * phase_id. The list view renders all phases at once, and status mapping IDs are
 * per-phase (a phase either has its own mappings or falls back to the project
 * defaults), so a single phase's statuses cannot bucket tasks from other phases.
 */
export const getProjectStatusesByPhase = withAuth(async (
    user,
    { tenant },
    projectId: string
): Promise<Record<string, ProjectStatus[]> | ProjectActionError> => {
    try {
        const { knex } = await createTenantKnex();

        // Resolve every phase's statuses inside a single transaction, verifying
        // access once. The actual resolution batches all phases into 3 queries
        // total (see resolveAllPhaseStatusesInternal) rather than querying per
        // phase, which previously also opened a transaction per phase.
        return await withTransaction(knex, async (trx: Knex.Transaction) => {
            if (!await hasPermission(user, 'project', 'read', trx)) {
                throw new Error('Permission denied: Cannot read project');
            }
            await assertProjectReadAllowed(trx, tenant, user as IUserWithRoles, projectId);

            const phases = await ProjectModel.getPhases(trx, tenant, projectId);
            return resolveAllPhaseStatusesInternal(trx, tenant, projectId, phases);
        });
    } catch (error) {
        console.error('Error fetching project statuses by phase:', error);
        const expected = projectActionErrorFrom(error);
        if (expected) {
            return expected;
        }
        throw error;
    }
});

// Resolve the effective statuses for every phase in 3 queries total, regardless
// of phase count: one query for all of the project's status mappings (phase
// rows + the phase_id IS NULL defaults), grouped by phase in memory, then two
// queries to resolve every referenced standard/custom status. This replaces the
// per-phase query fan-out of looping resolvePhaseStatusesInternal.
async function resolveAllPhaseStatusesInternal(
    trx: Knex.Transaction,
    tenant: string,
    projectId: string,
    phases: IProjectPhase[]
): Promise<Record<string, ProjectStatus[]>> {
    const allMappings = await tenantScopedTable(trx, 'project_status_mappings', tenant)
        .where('project_id', projectId)
        .orderBy('display_order') as IProjectStatusMapping[];

    // Split into per-phase groups and the project-level defaults (phase_id null).
    // Iteration order follows the display_order sort, so each group stays ordered.
    const defaultMappings: IProjectStatusMapping[] = [];
    const mappingsByPhase = new Map<string, IProjectStatusMapping[]>();
    for (const mapping of allMappings) {
        if (mapping.phase_id) {
            const list = mappingsByPhase.get(mapping.phase_id);
            if (list) {
                list.push(mapping);
            } else {
                mappingsByPhase.set(mapping.phase_id, [mapping]);
            }
        } else {
            defaultMappings.push(mapping);
        }
    }

    // A phase uses its own mappings when present, otherwise the project defaults
    // — mirroring ProjectModel.getEffectiveStatusMappings, but without a query.
    const effectiveByPhase = new Map<string, IProjectStatusMapping[]>();
    for (const phase of phases) {
        const own = mappingsByPhase.get(phase.phase_id);
        effectiveByPhase.set(phase.phase_id, own && own.length > 0 ? own : defaultMappings);
    }

    // Resolve every referenced status across all phases in 2 queries.
    const effectiveMappings = Array.from(effectiveByPhase.values()).flat();
    const { standardMap, customMap } = await fetchStatusesForMappings(trx, tenant, effectiveMappings);

    const result: Record<string, ProjectStatus[]> = {};
    for (const phase of phases) {
        const mappings = effectiveByPhase.get(phase.phase_id) ?? [];
        result[phase.phase_id] = mapStatusMappingsToStatuses(mappings, standardMap, customMap);
    }
    return result;
}

export const addStatusToProject = withAuth(async (user, { tenant }, projectId: string, statusData: Omit<IStatus, 'status_id' | 'created_at' | 'updated_at'>): Promise<IStatus | ProjectActionError> => {
    try {
        const { knex } = await createTenantKnex();
        const denied = await checkPermission(user, 'project', 'update', knex);
        if (denied) return denied;

        return await withTransaction(knex, async (trx: Knex.Transaction) => {
            const updateDecision = await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, projectId, 'update');
            assertProjectChildFieldsWritable(updateDecision.redactedFields, 'statuses', [
                ...Object.keys(statusData), 'status_id', 'tenant',
            ]);
            assertProjectChildFieldsWritable(updateDecision.redactedFields, 'project_status_mappings', [
                'project_status_mapping_id', 'tenant', 'project_id', 'status_id', 'is_standard',
                'custom_name', 'display_order', 'is_visible', 'created_at', 'updated_at',
            ]);
            return await ProjectModel.addStatusToProject(trx, tenant, projectId, statusData);
        });
    } catch (error) {
        console.error('Error adding status to task:', error);
        const expected = projectActionErrorFrom(error);
        if (expected) {
            return expected;
        }
        throw error;
    }
});

export const updateProjectStatus = withAuth(async (
    user,
    { tenant },
    projectId: string,
    statusId: string,
    statusData: Partial<IStatus>,
    mappingData: Partial<IProjectStatusMapping>
): Promise<IStatus | ProjectActionError> => {
    try {
        const { knex } = await createTenantKnex();
        const denied = await checkPermission(user, 'project', 'update', knex);
        if (denied) return denied;

        const updatedStatus = await withTransaction(knex, async (trx: Knex.Transaction) => {
            const relatedProjectIds = await resolveProjectIdsForStatus(trx, tenant, statusId);
            if (!relatedProjectIds.includes(projectId)) {
                throw new Error('Project status is not associated with the supplied project');
            }
            const affectedProjectIds = Array.from(new Set([projectId, ...relatedProjectIds]));
            if ('tenant' in statusData || 'status_id' in statusData || 'tenant' in mappingData || 'project_id' in mappingData) {
                throw new Error('Permission denied: Cannot change project status ownership');
            }
            // Each check locks its project, so take them one at a time in sorted order.
            const decisions: Awaited<ReturnType<typeof assertProjectMutationAllowed>>[] = [];
            for (const affectedProjectId of sortedIds(affectedProjectIds)) {
                decisions.push(await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, affectedProjectId, 'update'));
            }
            await lockStatus(trx, tenant, statusId);
            assertStatusProjectsLocked(await resolveProjectIdsForStatus(trx, tenant, statusId), affectedProjectIds);
            for (const decision of decisions) {
                const projectFields = [
                    ...(Object.keys(statusData).includes('name') ? ['status_name'] : []),
                    ...(Object.keys(statusData).includes('is_closed') ? ['is_closed'] : []),
                    ...(Object.keys(mappingData).includes('custom_name') ? ['status_name'] : []),
                    ...(Object.keys(mappingData).includes('status_id') ? ['status'] : []),
                ];
                assertProjectFieldsWritable(decision.redactedFields, projectFields);
                assertProjectChildFieldsWritable(decision.redactedFields, 'statuses', Object.keys(statusData));
                assertProjectChildFieldsWritable(decision.redactedFields, 'project_status_mappings', Object.keys(mappingData));
            }

            const status = await ProjectModel.updateProjectStatus(trx, tenant, statusId, statusData, mappingData);
            // Only the answer is narrowed: any affected project's hidden status fields are omitted.
            return Object.fromEntries(Object.entries(status).filter(([field]) => !decisions.some(
                ({ redactedFields }) => isProjectChildFieldRedacted(redactedFields, 'statuses', field),
            ))) as IStatus;
        });

        // If the status is closed, publish project closed event
        if (statusData.is_closed) {
            await publishWorkflowEvent({
                eventType: 'PROJECT_CLOSED',
                payload: buildProjectClosedPayload({
                    projectId,
                    closedByUserId: user.user_id,
                    statusChanges: statusData as Record<string, unknown>,
                }),
                ctx: {
                    tenantId: tenant,
                    actor: { actorType: 'USER', actorUserId: user.user_id },
                },
            });
        }

        return updatedStatus;
    } catch (error) {
        console.error('Error updating project status:', error);
        const expected = projectActionErrorFrom(error);
        if (expected) {
            return expected;
        }
        throw error;
    }
});

export const deleteProjectStatus = withAuth(async (user, { tenant }, projectId: string, statusId: string): Promise<void | ProjectActionError> => {
    try {
        const { knex } = await createTenantKnex();
        const denied = await checkPermission(user, 'project', 'delete', knex);
        if (denied) return denied;

        await withTransaction(knex, async (trx: Knex.Transaction) => {
            const projectIds = await resolveProjectIdsForStatus(trx, tenant, statusId);
            if (!projectIds.includes(projectId)) {
                throw new Error('Project status is not associated with the supplied project');
            }
            const statusDeletionWrites: ProjectDeletionWrite[] = [
                { resource: 'statuses' },
                { resource: 'project_status_mappings' },
            ];
            // One sorted pass over every affected project before the first check, then the status row.
            const lockedProjectIds = await resolveStatusDeletionProjectIds(trx, tenant, statusId, projectId);
            await lockProjects(trx, tenant, lockedProjectIds);
            await lockStatus(trx, tenant, statusId);
            assertStatusProjectsLocked(
                await resolveStatusDeletionProjectIds(trx, tenant, statusId, projectId),
                lockedProjectIds,
            );
            for (const affectedProjectId of projectIds) {
                await assertProjectDeletionAllowed(
                    trx,
                    tenant,
                    user as IUserWithRoles,
                    affectedProjectId,
                    statusDeletionWrites,
                    false,
                    [{ table: 'statuses', keyColumn: 'status_id', ids: [statusId], projectId: affectedProjectId }],
                );
            }
            await ProjectModel.deleteProjectStatus(trx, tenant, statusId);
        });
    } catch (error) {
        console.error('Error deleting project status:', error);
        const expected = projectActionErrorFrom(error);
        if (expected) {
            return expected;
        }
        throw error;
    }
});
