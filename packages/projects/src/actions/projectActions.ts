'use server';

import { isMspPrincipalUserType, projectUserForPicker } from '@alga-psa/types';
import { searchClientsForPicker, type SearchClientsForPickerParams } from '@alga-psa/shared/ticketClients/clientPicker';
import { deriveSearchIdentifierMatch } from '@alga-psa/shared/ticketClients/searchIdentifier';
import { Knex } from 'knex';
import ProjectModel from '../models/project';
import ProjectTaskModel from '../models/projectTask';
import type {
  IClient,
  IClientLocation,
  ClientLocationView,
  ClientLocationContact,
  HolderEquipmentResult,
  ClientQuickViewAccess,
  ClientQuickViewContactOption,
  ClientLocationMutation,
  IClientWithLocation,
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
import { getAllUsersBasic, findUserById } from '@alga-psa/user-composition/actions/userQueryActions';
// eslint-disable-next-line custom-rules/no-feature-to-feature-imports -- server action calling another server action; cannot use React context composition
import { getContactByContactNameId } from '@alga-psa/clients/actions/contact-actions/contactActions';
// eslint-disable-next-line custom-rules/no-feature-to-feature-imports -- secure Projects client quick-view loader composes the existing detailed client query after its own authorization decision
import { getClientById } from '@alga-psa/clients/actions/queryActions';
// eslint-disable-next-line custom-rules/no-feature-to-feature-imports -- retain the existing client mutation workflow behind this authorization and redaction boundary
import { updateClient } from '@alga-psa/clients/actions/clientActions';
// eslint-disable-next-line custom-rules/no-feature-to-feature-imports -- preserve location write semantics after applying this drawer's source and field authorization
import { createClientLocation, deleteClientLocation, setDefaultClientLocation, updateClientLocation } from '@alga-psa/clients/actions/clientLocationActions';
import { withAuth, withOptionalAuth } from '@alga-psa/auth';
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
import { findTagsByEntityId, findTagsByEntityIds } from '@alga-psa/tags/actions/tagActions';
import { attachDisplayTags } from '@alga-psa/tags/lib/displayTags';
import { deleteEntityTags, deleteEntitiesTags } from '@alga-psa/tags/lib/tagCleanup';
import { actionError, isActionMessageError, isActionPermissionError, permissionError } from '@alga-psa/ui/lib/errorHandling';
import type { ActionMessageError, ActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import type { ITag } from '@alga-psa/types';
import { projectOwnTagRows } from '@alga-psa/authorization/projectTaskTagAccess';
import { filterAuthorizedTicketIds } from './projectTaskActions';
import { applyTicketLinkRestriction } from '../lib/taskTicketMapping';
import { revalidatePath } from 'next/cache';
import {
  assertProjectActionAllowed,
  assertProjectCandidateAllowed,
  assertProjectCreateAllowed,
  assertProjectCreateFieldsAllowed,
  assertProjectRecordActionAllowed,
  createClientReadDecider,
  createProjectReadAuthorizer,
  decideProjectResponseProjection,
  readProjectRecord,
} from '../lib/projectReadAuthorization';
import { loadProjectRowsByDecision, projectPickerProjection, projectReadProjection, projectRestrictedFields } from '../lib/projectListProjection';
import { submittedProjectFields } from '../lib/projectCreateSubmittedFields';
import { resolveProjectDeletionEffects, type ProjectDeletionRoot } from '../lib/projectDeletionFootprint';
import { projectChecklistItemsByTask } from '../lib/projectChecklistProjection';
import { projectTaskRelationRows } from '../lib/projectTaskRelationProjection';
import { isProjectAccessDenial } from '../lib/projectAccessDenial';
import { resolveExternalDependencyProjectIds, resolveProjectDeletionScope } from '../lib/projectDeletionScope';
import { lockProjects, sortedIds } from '../lib/projectLocks';
import {
  assertProjectChildFieldsWritable,
  assertProjectFieldsWritable,
  isProjectChildFieldRedacted,
  isProjectReadFieldHidden,
  isWholeProjectRedacted,
  PROJECT_SEARCH_INDEX_TYPES,
  type ProjectReadDecision,
} from '../lib/projectReadProjection';
import { projectFamilyRow, projectFamilyRows } from '../lib/projectFamilyProjection';
import { canReadTaskComments, createSearchableTaskCommentRelation, canReadTaskCommentSources } from '../lib/taskComments/taskCommentAuthorization';
import { canSearchProjectLinks } from '@alga-psa/authorization/projectSearchAuthorization';
import { restrictProjectLinkSearch } from '@alga-psa/shared/lib/tickets/restrictTicketOriginSearch';
import { tenantScopedTable } from '../lib/tenantScopedTable';
import {
  checkPermission,
  decideAuthorizedProjects,
  filterAuthorizedProjects,
  loadProjectsWithPhases,
} from '../lib/projectsWithPhases';
import {
    createRecordProjectionPolicy,
    PROJECT_RECORD_SOURCE,
    PROJECT_PHASE_RECORD_SOURCE,
    PROJECT_TASK_RECORD_SOURCE,
    PROJECT_STATUS_MAPPING_SOURCE,
} from '@alga-psa/authorization/recordProjectionDescriptors';
import { countActiveStockClaims } from '@alga-psa/inventory/lib/staging';
import { isClientTagFieldHidden, isClientQuickViewFieldHidden, isClientLocationFieldHidden, isClientLocationFieldWriteRestricted, isClientLocationResourceHidden, isContactIdentityHidden, isClientPropertyObject, hasHiddenClientProperty, projectClientQuickViewProperties } from '@alga-psa/authorization/clientFieldRedaction';
import { createClientAccessDecider, createContactReadDecider } from '@alga-psa/authorization/clientReadAuthorization';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { resolveResourceSurface } from '@alga-psa/authorization/recordCreateAuthorization';
import { isReadFieldHidden, isRecordFieldHidden, projectReadableRecord } from '@alga-psa/authorization/recordProjection';
import { authorizeReadableAssets, createAssetReadContext } from '@alga-psa/authorization/assetReadAuthorization';
import { isFieldHiddenByRedaction } from '@alga-psa/authorization/redaction';
import { loadHolderEquipment } from '@alga-psa/shared/models/holderEquipmentModel';
import { applyProjectStatusChanges, type ProjectStatusChanges } from '../lib/projectStatusMutations';
import type { ClientPickerOption } from '@alga-psa/ui/components/ClientPicker';

type ProjectActionError = ActionMessageError | ActionPermissionError;

export const getProjectSurfaceAccess = withAuth(async (user, { tenant }): Promise<{ closedFields: string[]; closedOperations: string[] }> => {
  const { knex } = await createTenantKnex();
  return resolveResourceSurface(knex, { tenant, user, resourceType: 'project' });
});

const CLIENT_QUICK_VIEW_READ_ONLY_FIELDS = new Set([
  'client_id', 'tenant', 'created_at', 'updated_at', 'account_manager_full_name',
  'logoUrl', 'logoWideUrl', 'location_email', 'location_phone', 'location_phone_extension',
  'location_country_code', 'location_address', 'quickViewAccess',
]);

const CLIENT_LOCATION_READ_ONLY_FIELDS = new Set([
  'location_id', 'client_id', 'tenant', 'created_at', 'updated_at', 'redactedFields', 'writeRestrictedFields', 'quickViewResources',
]);

const PRIMARY_CONTACT_FIELDS = ['properties.primary_contact_id', 'properties.primary_contact_name'] as const;

function filterQuickViewProperties(
  patch: Record<string, unknown>, stored: Record<string, unknown>, fields: readonly string[], parent = 'properties',
): Record<string, unknown> {
  return Object.fromEntries(Object.entries(patch).flatMap(([key, value]) => {
    const path = `${parent}.${key}`;
    const current = Object.hasOwn(stored, key) ? stored[key] : undefined;
    if (isClientQuickViewFieldHidden(fields, path, false)) return [];
    if (!isClientPropertyObject(value)) {
      // A scalar or array replacing a stored container must not erase its protected descendants.
      if (((isClientPropertyObject(current) || Array.isArray(current)) && hasHiddenClientProperty(current, fields, path))
        || (Array.isArray(value) && hasHiddenClientProperty(value, fields, path))) return [];
      return [[key, value]];
    }
    if (Array.isArray(current) && hasHiddenClientProperty(current, fields, path)) return [];
    const nested = filterQuickViewProperties(value, isClientPropertyObject(current) ? current : {}, fields, path);
    return Object.keys(nested).length ? [[key, { ...(isClientPropertyObject(current) ? current : {}), ...nested }]] : [];
  }));
}

/** Check submitted paths before merging the patch with stored siblings. */
function findRestrictedClientPatchField(
  patch: Record<string, unknown>, stored: Record<string, unknown>, fields: readonly string[], parent?: string,
): string | undefined {
  for (const [key, value] of Object.entries(patch)) {
    const path = parent ? `${parent}.${key}` : key;
    const current = Object.hasOwn(stored, key) ? stored[key] : undefined;
    if (isClientQuickViewFieldHidden(fields, path, !parent && key !== 'properties')) return path;
    if (parent || key === 'properties') {
      if (isClientPropertyObject(value)) {
        if (Array.isArray(current) && hasHiddenClientProperty(current, fields, path)) return path;
        const restricted = findRestrictedClientPatchField(value, isClientPropertyObject(current) ? current : {}, fields, path);
        if (restricted) return restricted;
      } else if (((isClientPropertyObject(current) || Array.isArray(current)) && hasHiddenClientProperty(current, fields, path))
        || (Array.isArray(value) && hasHiddenClientProperty(value, fields, path))) {
        return path;
      }
    }
  }
}

function restrictedQuickViewFieldError(field: string) {
  return actionError(`You do not have permission to change ${field}. Reload to refresh your editing permissions.`);
}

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
        if (error.message === 'Permission denied by record authorization: Cannot read project') {
            return permissionError('Permission denied: Cannot read project');
        }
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

/** Loads display fields only after the project is authorized and its lookup keys are projected. */
async function readProjectDetail(trx: Knex.Transaction, tenant: string, user: IUserWithRoles, projectId: string) {
    const { project, decision } = await readProjectRecord(trx, tenant, user, projectId);
    const showAssignedUser = !isRecordFieldHidden('project', 'assigned_user_name', decision.redactedFields);
    const { assigned_to, ...withoutAssignee } = project;
    const [enriched] = await ProjectModel.enrichDisplayData(trx, tenant, [showAssignedUser ? project : withoutAssignee]);
    const projected = projectReadProjection(enriched, decision.redactedFields);
    if (!projected) throw new Error('Permission denied: Cannot read project');
    const assignee = showAssignedUser && assigned_to ? await findUserById(assigned_to) : null;
    const assignedUser = assignee ? { ...projectUserForPicker(assignee), roles: [] } : null;
    await projectAssignedContacts(trx, tenant, user, [projected]);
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

export type ProjectPickerClient = ClientPickerOption & { logoUrl: string | null };

async function getAuthorizedProjectPickerClients(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  ids?: string[],
): Promise<Array<{ client: ClientPickerOption; redactedFields: string[] }>> {
  if (!await hasPermission(user, 'client', 'read', trx)) return [];
  const scopedQuery = tenantScopedTable(trx, 'clients as c', tenant)
    .select('c.client_id', 'c.client_name', 'c.client_type', 'c.is_inactive').orderBy('c.client_name', 'asc');
  (await createClientScopeContext(trx, tenant, user).then((scope) => scope.narrowing('client', 'c'))).apply(scopedQuery);
  if (ids) scopedQuery.whereIn('c.client_id', ids);
  const rows = await scopedQuery;
  const decide = await createClientReadDecider(trx, tenant, user);
  const clients = rows as Array<{ client_id: string; client_name: string; client_type: IClient['client_type']; is_inactive: boolean }>;
  const decisions = await Promise.all(clients.map((client) => decide(client)));
  const redactionsByClientId = new Map(clients.map((client, index) => [client.client_id, decisions[index]?.redactedFields ?? []]));
  return projectPickerProjection(clients, decisions)
    .filter((client) => client.client_name !== null)
    .map((client) => ({ client: { ...client, client_name: client.client_name! }, redactedFields: redactionsByClientId.get(client.client_id) ?? [] }));
}

export const getAllClientsForProjects = withAuth(async (user, { tenant }): Promise<ProjectPickerClient[]> => {
  return loadProjectPickerClients(tenant, user);
});

/** A saved filter can be dropped only when authorized lookup confirms the client is gone. */
export const isSavedProjectViewClientObsolete = withAuth(async (user, { tenant }, clientId: string): Promise<boolean> => {
  const { knex } = await createTenantKnex();
  return withTransaction(knex, async (trx: Knex.Transaction) => {
    if (!await hasPermission(user, 'client', 'read', trx)) return false;
    const narrowing = await (await createClientScopeContext(trx, tenant, user)).narrowing('client', 'c');
    // A scoped miss cannot distinguish an obsolete reference from a client outside the reader's scope.
    if (narrowing.narrowed) return false;
    const decide = await createClientReadDecider(trx, tenant, user);
    const { allowed, redactedFields } = await decide({ client_id: clientId });
    if (!allowed || isClientQuickViewFieldHidden(redactedFields, 'client_id')
      || isClientQuickViewFieldHidden(redactedFields, 'client_name')) return false;

    const rows = await narrowing.apply(tenantScopedTable(trx, 'clients as c', tenant))
      .whereIn('c.client_id', [clientId])
      .select('c.client_id');
    return rows.length === 0;
  });
});

/** Table decoration for clients referenced by visible project rows. */
export const getProjectTableClients = withAuth(async (user, { tenant }, ids: string[]): Promise<ClientPickerOption[]> => {
  if (!ids.length) return [];
  const { knex } = await createTenantKnex();
  const clients = await withTransaction(knex, (trx: Knex.Transaction) =>
    getAuthorizedProjectPickerClients(trx, tenant, user, [...new Set(ids)].slice(0, 100)));
  return clients.map(({ client }) => client);
});

async function loadProjectPickerClients(tenant: string, user: IUserWithRoles): Promise<ProjectPickerClient[]> {
  const { knex } = await createTenantKnex();
  const clients = await withTransaction(knex, (trx: Knex.Transaction) =>
    getAuthorizedProjectPickerClients(trx, tenant, user));
  return attachProjectPickerLogos(tenant, clients);
}

async function attachProjectPickerLogos(
  tenant: string,
  clients: Array<{ client: ClientPickerOption; redactedFields: readonly string[] }>,
): Promise<ProjectPickerClient[]> {
  if (clients.length === 0) {
    return [];
  }

  // Redact identity-derived presentation before logo hydration: a policy that hides a client's
  // name or logo must not trigger a lookup for that client's stored image.
  const canReadLogo = (fields: readonly string[]) =>
    !['logoUrl', 'client_logo_url'].some(field => isClientQuickViewFieldHidden(fields, field));
  const logoEligibleIds = clients
    .filter(({ redactedFields }) => canReadLogo(redactedFields))
    .map(({ client }) => client.client_id);
  const logoUrlsMap = logoEligibleIds.length > 0
    ? await getClientLogoUrlsBatch(logoEligibleIds, tenant)
    : new Map<string, string | null>();

  return clients.map(({ client, redactedFields }) => ({
    ...client,
    logoUrl: canReadLogo(redactedFields) ? logoUrlsMap.get(client.client_id) ?? null : null,
  }));
}

/** Authorize the matching IDs before counting or slicing the page. */
export const searchProjectClientsForPicker = withAuth(async (
  user, { tenant }, params: SearchClientsForPickerParams = {},
): Promise<{ clients: ProjectPickerClient[]; total: number }> => {
  const { knex } = await createTenantKnex();
  if (!await hasPermission(user, 'client', 'read', knex)) return { clients: [], total: 0 };

  const narrowing = await (await createClientScopeContext(knex, tenant, user)).narrowing('client', 'c');
  const redactions = new Map<string, string[]>();
  const isLookup = Boolean(params.ids?.length);
  const { clients, total } = await searchClientsForPicker(knex, tenant, user, params, {
    narrowQuery: (query) => narrowing.apply(query),
    searchNameOnly: true,
    includeLogos: false,
    filterClientIds: async (ids, trx) => {
      const decide = await createClientReadDecider(trx, tenant, user);
      for (let offset = 0; offset < ids.length; offset += 100) {
        await Promise.all(ids.slice(offset, offset + 100).map(async (client_id) => {
          const { allowed, redactedFields } = await decide({ client_id });
          const hidden = (field: string) => isClientQuickViewFieldHidden(redactedFields, field);
          if (!allowed || hidden('client_id') || hidden('client_name')) return;
          if (!isLookup && (
            (params.status !== 'all' && hidden('is_inactive'))
            || (params.clientType && params.clientType !== 'all' && hidden('client_type'))
            || (params.tags?.length && (hidden('tags') || hidden('displayTags')))
          )) return;
          redactions.set(client_id, redactedFields);
        }));
      }
      return new Set(redactions.keys());
    },
  });
  const page = clients.flatMap((row) => {
    const redactedFields = redactions.get(row.client_id);
    if (!redactedFields) return [];
    const [client] = projectPickerProjection([row], [{ allowed: true, redactedFields }]);
    if (!client || client.client_name === null) return [];
    return [{ client: { ...client, client_name: client.client_name }, redactedFields }];
  });
  const withLogos = await attachProjectPickerLogos(tenant, page);
  const tagged = await attachDisplayTags(knex, tenant, user, 'client', withLogos.filter(({ client_id }) => {
    const fields = redactions.get(client_id) ?? [];
    return !isClientTagFieldHidden(fields);
  }), (client) => client.client_id);
  const byId = new Map(tagged.map((client) => [client.client_id, client]));
  return { clients: withLogos.map((client) => byId.get(client.client_id) ?? client), total };
});

class QuickViewAccessDenied extends Error {}

/** Detailed client hydration for the Projects quick view. Picker fields are never used as a detail fallback. */
export const getProjectClientQuickView = withAuth(async (
  user,
  { tenant },
  clientId: string,
  sourceProjectId?: string,
): Promise<IClientWithLocation | null> => {
  const { knex } = await createTenantKnex();
  if (!await hasPermission(user, 'client', 'read', knex)) {
    throw new QuickViewAccessDenied('Permission denied: Cannot read clients');
  }
  if (sourceProjectId && !await hasPermission(user, 'project', 'read', knex)) {
    throw new QuickViewAccessDenied('Permission denied: Cannot read project');
  }

  const decision = await withTransaction(knex, (trx: Knex.Transaction) =>
    authorizeProjectClientQuickView(trx, tenant, user as IUserWithRoles, clientId, sourceProjectId));
  if (!decision) return null;

  // This detailed action is called only after both coarse and record authorization. Mask again at the
  // returning boundary because the shared legacy query itself is not redaction-aware.
  const client = await getClientById(clientId);
  if (!client) return null;
  const fields = decision;
  // The HTTP roster supplies the saved assignment only after contact authorization.
  // Client hydration and unrelated saves never need to wait for that authorization.
  const propertyRedactions = [...fields, ...PRIMARY_CONTACT_FIELDS];
  const masked = { ...client } as Record<string, unknown>;
  for (const field of Object.keys(masked)) {
    if (field === 'properties' && isClientPropertyObject(client.properties)) {
      masked.properties = projectClientQuickViewProperties(client.properties, propertyRedactions, null);
    } else if (isClientQuickViewFieldHidden(fields, field)
      || ((field === 'tags' || field === 'displayTags') && isClientTagFieldHidden(fields))) {
      masked[field] = null;
    }
  }
  const identitySensitiveImage = isClientQuickViewFieldHidden(decision, 'client_name')
    || isClientQuickViewFieldHidden(decision, 'logoUrl')
    || isClientQuickViewFieldHidden(decision, 'logoWideUrl');
  if (identitySensitiveImage) {
    masked.logoUrl = null;
    masked.logoWideUrl = null;
  }
  const [update, remove, createTicket] = await Promise.all([
    hasPermission(user, 'client', 'update', knex),
    hasPermission(user, 'client', 'delete', knex),
    hasPermission(user, 'ticket', 'create', knex),
  ]);
  const recordCapabilities = await withTransaction(knex, async (trx: Knex.Transaction) => {
    const decideUpdate = await createClientAccessDecider(trx, tenant, user as IUserWithRoles, 'update');
    const decideDelete = await createClientAccessDecider(trx, tenant, user as IUserWithRoles, 'delete');
    return { update: update ? await decideUpdate({ client_id: clientId }) : null,
      delete: remove && (await decideDelete({ client_id: clientId })).allowed };
  });
  const access: ClientQuickViewAccess = {
    redactedFields: fields,
    writeRestrictedFields: recordCapabilities.update?.redactedFields ?? [],
    canUpdate: recordCapabilities.update?.allowed === true,
    canDelete: recordCapabilities.delete,
    canManageLocations: recordCapabilities.update?.allowed === true
      && !isClientLocationResourceHidden([...decision, ...recordCapabilities.update.redactedFields]),
    canCreateTicket: createTicket && !isClientQuickViewFieldHidden(decision, 'client_name'),
  };
  return { ...masked, quickViewAccess: access } as unknown as IClientWithLocation;
});

/** Read the drawer's tags under the same client and source-project rules as its details. */
export const getProjectClientQuickViewTags = withAuth(async (
  user, { tenant }, clientId: string, sourceProjectId?: string,
) => {
  const { knex } = await createTenantKnex();
  if (!await hasPermission(user, 'client', 'read', knex)
    || (sourceProjectId && !await hasPermission(user, 'project', 'read', knex))) return [];

  const fields = await withTransaction(knex, (trx: Knex.Transaction) =>
    authorizeProjectClientQuickView(trx, tenant, user, clientId, sourceProjectId));
  if (!fields || isClientTagFieldHidden(fields)) return [];
  return findTagsByEntityId(clientId, 'client');
});

/** Replacement contact options for a project editor's selected client. */
export const getProjectContactOptions = withAuth(async (user, { tenant }, clientId: string) => {
  const { knex } = await createTenantKnex();
  if (!await hasPermission(user, 'project', 'update', knex)
    || !await hasPermission(user, 'client', 'read', knex)) return [];

  return withTransaction(knex, async (trx: Knex.Transaction) => {
    const fields = await authorizeProjectClientQuickView(trx, tenant, user, clientId);
    if (!fields) return [];
    const options = await loadQuickViewContacts(trx, tenant, user, clientId, []);
    return options.map(({ contact_name_id, full_name }) => ({ contact_name_id, full_name }));
  });
});

/** Minimal active contacts for the client drawer's default-contact picker. */
export const getProjectClientQuickViewContacts = withAuth(async (
  user,
  { tenant },
  clientId: string,
  sourceProjectId?: string,
): Promise<ClientQuickViewContactOption[]> => {
  const { knex } = await createTenantKnex();
  if (!await hasPermission(user, 'client', 'read', knex)) {
    throw new Error('Permission denied: Cannot read clients');
  }
  if (!await hasPermission(user, 'contact', 'read', knex)) {
    throw new Error('Permission denied: Cannot read contacts');
  }
  if (sourceProjectId && !await hasPermission(user, 'project', 'read', knex)) {
    throw new Error('Permission denied: Cannot read project');
  }

  return withTransaction(knex, async (trx: Knex.Transaction) => {
    const clientRedactions = await authorizeProjectClientQuickView(
      trx, tenant, user as IUserWithRoles, clientId, sourceProjectId,
    );
    if (!clientRedactions) return [];

    const options = await loadQuickViewContacts(trx, tenant, user, clientId, clientRedactions);
    if (!options.length) return options;
    const client = await tenantScopedTable(trx, 'clients', tenant).where({ client_id: clientId })
      .first<Pick<IClient, 'properties'>>('properties');
    const defaultContactId = client?.properties?.primary_contact_id;
    return options.map((option) => option.contact_name_id === defaultContactId
      ? { ...option, isDefault: true }
      : option);
  });
});

async function loadQuickViewContacts(
  trx: Knex.Transaction, tenant: string, user: IUserWithRoles, clientId: string,
  clientFields: readonly string[], ids?: string[],
): Promise<ClientQuickViewContactOption[]> {
  if (PRIMARY_CONTACT_FIELDS.some((field) => isClientQuickViewFieldHidden(clientFields, field))) return [];
  const contacts = await loadReadableContactOptions(trx, tenant, user, { clientId, ids });
  return contacts.map(({ contact_name_id, full_name, email }) => ({ contact_name_id, full_name, email }));
}

async function loadReadableContactOptions(
  trx: Knex.Transaction, tenant: string, user: IUserWithRoles,
  selection: { clientId: string; ids?: string[] } | { assignedContactIds: string[]; includeInactive?: boolean; lock?: boolean },
): Promise<Array<ClientQuickViewContactOption & { client_id: string }>> {
  if (!await hasPermission(user, 'contact', 'read', trx)) return [];

  const scope = await createClientScopeContext(trx, tenant, user);
  const facade = tenantDb(trx, tenant);
  const query = facade.table('contacts')
    .select<Array<ClientQuickViewContactOption & { client_id: string }>>(
      'contacts.contact_name_id', 'contacts.full_name', 'contacts.email',
      'contacts.client_id',
    )
    .orderBy('contacts.full_name', 'asc');
  facade.tenantJoin(query, 'clients', 'contacts.client_id', 'clients.client_id');
  (await scope.narrowing('client', 'clients')).apply(query);
  (await scope.narrowing('contact', 'contacts')).apply(query);
  if ('assignedContactIds' in selection) {
    // An existing assignment is editable if the contact is readable at its current client.
    query.whereIn('contacts.contact_name_id', selection.assignedContactIds);
    if (!selection.includeInactive) query.whereRaw('coalesce(contacts.is_inactive, false) = false');
    if (selection.lock) query.forShare('contacts');
  } else {
    query.where('contacts.client_id', selection.clientId)
      .whereRaw('coalesce(contacts.is_inactive, false) = false');
    if (selection.ids) query.whereIn('contacts.contact_name_id', selection.ids);
  }

  const rows = await query;
  if (rows.length === 0) return [];
  const decide = await createContactReadDecider(trx, tenant, user);
  const options = await Promise.all(rows.map(async (row) => {
    const { allowed, redactedFields } = await decide(row);
    const hidden = (...aliases: string[]) => isReadFieldHidden(redactedFields, aliases.flatMap(
      (field) => [field, `contacts.${field}`, `contact.${field}`, `values.${field}`],
    ));
    if (!allowed || isContactIdentityHidden(redactedFields)) return null;
    return {
      contact_name_id: row.contact_name_id,
      full_name: row.full_name,
      client_id: row.client_id,
      email: hidden('email') ? null : row.email,
    };
  }));
  return options.filter((option) => option !== null);
}

/** The project decision must preserve both lookup keys before resolving the readable contact. */
async function projectAssignedContacts(
    trx: Knex.Transaction, tenant: string, user: IUserWithRoles, projects: IProject[],
): Promise<void> {
    const ids = [...new Set(projects.flatMap(project =>
        project.client_id && project.contact_name_id && project.contact_name ? [project.contact_name_id] : [],
    ))];
    const options = ids.length ? await loadReadableContactOptions(trx, tenant, user, { assignedContactIds: ids, includeInactive: true }) : [];
    const readable = new Map(options.map(contact => [contact.contact_name_id, contact]));
    for (const project of projects) {
        const contact = project.contact_name_id && readable.get(project.contact_name_id);
        const name = contact && contact.client_id === project.client_id ? contact.full_name : undefined;
        if (project.contact_name_id && (!project.client_id || !project.contact_name || !name)) {
            delete project.contact_name_id;
            delete project.contact_name;
        } else if (name) {
            project.contact_name = name;
        }
    }
}

function isLocationResourceFieldHidden(fields: readonly string[], resource: 'contacts' | 'equipment') {
  return isFieldHiddenByRedaction(fields, [
    resource, `client_locations.${resource}`, `location_${resource}`, `clients.location_${resource}`,
  ], false);
}

async function loadQuickViewLocationContacts(
  trx: Knex.Transaction, tenant: string, user: IUserWithRoles, clientId: string,
  locationIds: string[], fields: readonly string[],
): Promise<Map<string, ClientLocationContact[]>> {
  const contacts = new Map<string, ClientLocationContact[]>();
  if (!locationIds.length || !isMspPrincipalUserType(user.user_type) || isLocationResourceFieldHidden(fields, 'contacts')
    || !await hasPermission(user, 'contact', 'read', trx)) return contacts;

  const db = tenantDb(trx, tenant);
  const query = db.table('contact_locations as cl')
    .where('contacts.client_id', clientId)
    .whereIn('cl.location_id', locationIds)
    .select<Array<ClientLocationContact & { location_id: string; client_id: string }>>(
      'cl.location_id', 'cl.is_primary', 'contacts.contact_name_id', 'contacts.full_name', 'contacts.client_id',
    )
    .orderBy('contacts.full_name', 'asc');
  db.tenantJoin(query, 'contacts', 'contacts.contact_name_id', 'cl.contact_name_id');
  const scope = await createClientScopeContext(trx, tenant, user);
  (await scope.narrowing('contact', 'contacts')).apply(query);

  const rows = await query;
  const decide = await createContactReadDecider(trx, tenant, user);
  const decisions = await Promise.all(rows.map(decide));
  rows.forEach((row, index) => {
    const decision = decisions[index];
    const redactions = [...fields, ...decision.redactedFields];
    if (!decision.allowed || isContactIdentityHidden(redactions)
      || isReadFieldHidden(redactions, [
        'contact_locations', 'client_locations.contacts', 'contact_locations.location_id', 'contact_locations.contact_name_id',
        'client_locations.contacts.contact_name_id', 'client_locations.contacts.full_name',
      ], false)) return;
    const list = contacts.get(row.location_id) ?? [];
    list.push({
      contact_name_id: row.contact_name_id,
      full_name: row.full_name,
      is_primary: isReadFieldHidden(redactions, [
        'is_primary', 'contact_locations.is_primary', 'client_locations.contacts.is_primary',
      ]) ? null : Boolean(row.is_primary),
    });
    contacts.set(row.location_id, list);
  });
  return contacts;
}

async function canReadQuickViewEquipment(trx: Knex.Transaction, user: IUserWithRoles, fields: readonly string[]) {
  return isMspPrincipalUserType(user.user_type) && !isLocationResourceFieldHidden(fields, 'equipment')
    && await hasPermission(user, 'asset', 'read', trx);
}

function isCheckoutFieldHidden(field: string, redactions: readonly string[]): boolean {
  return isRecordFieldHidden('asset', field, redactions)
    || isReadFieldHidden(redactions, [`checkouts.${field}`]);
}

/** Equipment requests recheck the same source and location used to render the card. */
export const getProjectClientLocationEquipment = withAuth(async (
  user, { tenant }, clientId: string, locationId: string, sourceProjectId?: string,
): Promise<HolderEquipmentResult | ActionPermissionError> => {
  const { knex } = await createTenantKnex();
  const denied = () => permissionError('Permission denied: Cannot read location equipment');
  if (!await hasPermission(user, 'client', 'read', knex)
    || (sourceProjectId && !await hasPermission(user, 'project', 'read', knex))) return denied();

  return withTransaction(knex, async (trx: Knex.Transaction) => {
    const fields = await authorizeProjectClientQuickView(trx, tenant, user, clientId, sourceProjectId)
      .catch((error: unknown) => {
        if (error instanceof QuickViewAccessDenied) return null;
        throw error;
      });
    if (!fields || isClientLocationResourceHidden(fields)
      || !await canReadQuickViewEquipment(trx, user, fields)) return denied();

    const location = await tenantDb(trx, tenant).table<IClientLocation>('client_locations')
      .where({ location_id: locationId, client_id: clientId, is_active: true }).first('location_id', 'location_name');
    if (!location) return denied();

    const assetContext = await createAssetReadContext(trx, tenant, user);
    const checkoutFieldsByAsset = new Map<string, readonly string[]>();
    const equipment = await loadHolderEquipment(trx, tenant, 'location', locationId, {
      filterReadableAssets: async (candidates) => {
        const readable = await authorizeReadableAssets(trx, tenant, assetContext,
          candidates.filter((asset) => asset.client_id === clientId));
        return readable.flatMap(({ asset, redactedFields }) => {
          const redactions = [...fields, ...redactedFields];
          const hidden = (field: string) => isRecordFieldHidden('asset', field, redactions);
          if (hidden('asset_id') || hidden('client_id')
            || isRecordFieldHidden('asset', 'holder', redactedFields)
            || isRecordFieldHidden('asset', 'physical_location', redactedFields)) return [];
          checkoutFieldsByAsset.set(asset.asset_id, redactions);
          // Project before traversal, so a parent display value cannot bypass masking via its children.
          return [{
            ...asset,
            ...(hidden('name') || hidden('asset_name') ? { asset_name: null } : {}),
            ...(hidden('asset_tag') ? { asset_tag: null } : {}),
            ...(hidden('asset_type') ? { asset_type: null } : {}),
            ...(hidden('serial_number') ? { serial_number: null } : {}),
            ...(hidden('status') || hidden('asset_status') ? { asset_status: null } : {}),
            ...(hidden('client_name') || isClientQuickViewFieldHidden(fields, 'client_name') ? { client_name: null } : {}),
            ...(isCheckoutFieldHidden('checkout_note', redactions) ? { checkout_note: null } : {}),
            ...(isCheckoutFieldHidden('expected_checkin_at', redactions) ? { expected_checkin_at: null } : {}),
          }];
        });
      },
    });
    const addressHidden = isClientQuickViewFieldHidden(fields, 'location_address')
      || ['address_line1', 'address_line2', 'address_line3', 'city', 'state_province',
        'postal_code', 'country_name', 'country_code'].some((field) => isClientLocationFieldHidden(fields, field));
    const locationAddress = addressHidden ? null : equipment.holder.location_address;
    const locationName = isClientLocationFieldHidden(fields, 'location_name') ? null : location.location_name?.trim();
    // The shared loader can use the raw address as its holder name. Build this label from visible values.
    const holderName = locationName || locationAddress || 'Unnamed location';
    const licenseSeats = equipment.license_seats.filter((seat) => seat.client_id === null || seat.client_id === clientId);
    return {
      ...equipment,
      holder: {
        ...equipment.holder,
        holder_name: holderName,
        client_name: isClientQuickViewFieldHidden(fields, 'client_name') ? null : equipment.holder.client_name,
        email: isClientLocationFieldHidden(fields, 'email') ? null : equipment.holder.email,
        location_address: locationAddress,
      },
      assets: equipment.assets.map((asset) => {
        const redactions = checkoutFieldsByAsset.get(asset.asset_id) ?? fields;
        return {
          ...asset,
          checked_out_at: isCheckoutFieldHidden('checked_out_at', redactions) ? null : asset.checked_out_at,
          acceptance_state: isCheckoutFieldHidden('acceptance_state', redactions) ? null : asset.acceptance_state,
          holder_name: asset.holder_kind === 'location' ? holderName : asset.holder_name,
        };
      }),
      license_seats: licenseSeats,
      summary: { ...equipment.summary, license_seat_count: licenseSeats.length },
    };
  });
});

/** Load drawer locations only after rechecking its client and optional project authorization. */
export const getProjectClientLocationsQuickView = withAuth(async (
  user,
  { tenant },
  clientId: string,
  sourceProjectId?: string,
): Promise<ClientLocationView[] | null> => {
  const { knex } = await createTenantKnex();
  if (!await hasPermission(user, 'client', 'read', knex)) {
    throw new Error('Permission denied: Cannot read clients');
  }
  if (sourceProjectId && !await hasPermission(user, 'project', 'read', knex)) {
    throw new Error('Permission denied: Cannot read project');
  }

  return withTransaction(knex, async (trx: Knex.Transaction) => {
    const redactedFields = await authorizeProjectClientQuickView(
      trx, tenant, user as IUserWithRoles, clientId, sourceProjectId,
    );
    if (!redactedFields) return null;
    if (isClientLocationResourceHidden(redactedFields)) return [];

    const locations = await tenantDb(trx, tenant).table<IClientLocation>('client_locations')
      .where({ client_id: clientId, is_active: true })
      .orderBy('is_default', 'desc')
      .orderBy('location_name', 'asc');

    const canReadEquipment = await canReadQuickViewEquipment(trx, user, redactedFields);
    const updateDecision = await hasPermission(user, 'client', 'update', trx)
      ? await (await createClientAccessDecider(trx, tenant, user, 'update'))({ client_id: clientId })
      : null;

    return locations.map((location) => {
      const hiddenFields = Object.keys(location).filter((field) => isClientLocationFieldHidden(redactedFields, field));
      const masked: Record<string, unknown> = { ...location };
      for (const field of hiddenFields) {
        masked[field] = null;
      }
      return {
        ...masked,
        redactedFields: hiddenFields,
        writeRestrictedFields: updateDecision?.allowed
          ? Object.keys(location).filter((field) => !CLIENT_LOCATION_READ_ONLY_FIELDS.has(field)
            && isClientLocationFieldWriteRestricted(updateDecision.redactedFields, field))
          : [],
        quickViewResources: { canReadEquipment },
      } as ClientLocationView;
    });
  });
});

/** Fetch the optional roster independently of location reads and writes. */
export const getProjectClientLocationContactsQuickView = withAuth(async (
  user, { tenant }, clientId: string, sourceProjectId?: string,
): Promise<Record<string, ClientLocationContact[]>> => {
  const { knex } = await createTenantKnex();
  if (!await hasPermission(user, 'client', 'read', knex)) {
    throw new QuickViewAccessDenied('Permission denied: Cannot read clients');
  }
  if (sourceProjectId && !await hasPermission(user, 'project', 'read', knex)) {
    throw new QuickViewAccessDenied('Permission denied: Cannot read project');
  }

  return withTransaction(knex, async (trx: Knex.Transaction) => {
    const fields = await authorizeProjectClientQuickView(trx, tenant, user, clientId, sourceProjectId);
    if (!fields || isClientLocationResourceHidden(fields)) return {};

    const locations = await tenantDb(trx, tenant).table<IClientLocation>('client_locations')
      .where({ client_id: clientId, is_active: true })
      .select('location_id');
    const contacts = await loadQuickViewLocationContacts(trx, tenant, user, clientId,
      locations.map((location) => location.location_id), fields);
    return Object.fromEntries(contacts);
  });
});

export const updateProjectClientLocationQuickView = withAuth(async (
  user,
  { tenant },
  clientId: string,
  locationId: string,
  updateData: Partial<Omit<IClientLocation, 'location_id' | 'tenant' | 'client_id' | 'created_at'>>,
  sourceProjectId?: string,
): Promise<void | ActionMessageError | ActionPermissionError> => {
  const { knex } = await createTenantKnex();
  if (!await hasPermission(user, 'client', 'read', knex)) {
    throw new Error('Permission denied: Cannot read clients');
  }
  if (!await hasPermission(user, 'client', 'update', knex)) {
    throw new Error('Permission denied: Cannot update client locations');
  }
  if (sourceProjectId && !await hasPermission(user, 'project', 'read', knex)) {
    throw new Error('Permission denied: Cannot read project');
  }

  const authorization = await withTransaction(knex, async (trx: Knex.Transaction) => {
    const redactedFields = await authorizeProjectClientQuickView(
      trx, tenant, user as IUserWithRoles, clientId, sourceProjectId,
    );
    if (!redactedFields) return null;
    const canUpdate = await createClientAccessDecider(trx, tenant, user as IUserWithRoles, 'update');
    const decision = await canUpdate({ client_id: clientId });
    if (!decision.allowed) throw new Error('Permission denied: Cannot update clients');
    const fields = [...redactedFields, ...decision.redactedFields];
    if (isClientLocationResourceHidden(fields)) {
      throw new Error('Permission denied: Cannot read client locations');
    }
    const location = await tenantDb(trx, tenant).table<IClientLocation>('client_locations')
      .where({ client_id: clientId, location_id: locationId, is_active: true })
      .first();
    return location ? fields : null;
  });
  if (!authorization) return actionError('Location not found');

  const restricted = Object.keys(updateData).find((field) =>
    !CLIENT_LOCATION_READ_ONLY_FIELDS.has(field) && isClientLocationFieldWriteRestricted(authorization, field),
  );
  if (restricted) return restrictedQuickViewFieldError(restricted);

  const safePatch = Object.fromEntries(Object.entries(updateData).filter(([field]) => !CLIENT_LOCATION_READ_ONLY_FIELDS.has(field)));
  const result = await updateClientLocation(locationId, safePatch);
  if (isActionMessageError(result) || isActionPermissionError(result)) {
    return result as ActionMessageError | ActionPermissionError;
  }
  return;
});

/** Location commands return no record; all subsequent reads use the masked loader. */
export const mutateProjectClientLocationQuickView = withAuth(async (
  user, { tenant }, clientId: string, mutation: ClientLocationMutation, sourceProjectId?: string,
): Promise<void | ActionMessageError | ActionPermissionError> => {
  const { knex } = await createTenantKnex();
  if (!await hasPermission(user, 'client', 'read', knex)
    || !await hasPermission(user, 'client', 'update', knex)) {
    throw new Error('Permission denied: Cannot update client locations');
  }
  if (sourceProjectId && !await hasPermission(user, 'project', 'read', knex)) {
    throw new Error('Permission denied: Cannot read project');
  }
  const fields = await withTransaction(knex, async (trx: Knex.Transaction) => {
    const redactions = await authorizeProjectClientQuickView(trx, tenant, user as IUserWithRoles, clientId, sourceProjectId);
    if (!redactions) throw new Error('Client not found');
    const decide = await createClientAccessDecider(trx, tenant, user as IUserWithRoles, 'update');
    const decision = await decide({ client_id: clientId });
    const fields = [...redactions, ...decision.redactedFields];
    if (!decision.allowed || isClientLocationResourceHidden(fields)) {
      throw new Error('Permission denied: Cannot update client locations');
    }
    if (mutation.kind !== 'create') {
      const row = await tenantDb(trx, tenant).table('client_locations')
        .where({ client_id: clientId, location_id: mutation.locationId, is_active: true }).first('location_id');
      if (!row) throw new Error('Location not found');
    }
    return fields;
  });
  let result;
  switch (mutation.kind) {
    case 'create': {
      const restricted = Object.keys(mutation.data).find((field) =>
        !CLIENT_LOCATION_READ_ONLY_FIELDS.has(field) && isClientLocationFieldWriteRestricted(fields, field),
      );
      if (restricted) return restrictedQuickViewFieldError(restricted);
      const safeData = Object.fromEntries(Object.entries(mutation.data).filter(([field]) => !CLIENT_LOCATION_READ_ONLY_FIELDS.has(field)));
      result = await createClientLocation(clientId, { ...safeData, client_id: clientId } as Parameters<typeof createClientLocation>[1]);
      break;
    }
    case 'delete': result = await deleteClientLocation(mutation.locationId); break;
    case 'setDefault':
      if (isClientLocationFieldHidden(fields, 'is_default')) return restrictedQuickViewFieldError('is_default');
      result = await setDefaultClientLocation(mutation.locationId); break;
    default: throw new Error('Invalid location operation');
  }
  if (isActionMessageError(result) || isActionPermissionError(result)) return result as ActionMessageError | ActionPermissionError;
});

/** Save only changed fields, keeping redacted database values server-side and returning a masked row. */
export const updateProjectClientQuickView = withOptionalAuth(async (
  user,
  context,
  clientId: string,
  updateData: Partial<Omit<IClient, 'account_manager_full_name'>>,
  sourceProjectId?: string,
): Promise<IClientWithLocation | ActionMessageError | ActionPermissionError | null> => {
  if (!user || !context) return permissionError('Sign in to save client details.');
  const { tenant } = context;
  const { knex } = await createTenantKnex();
  if (!await hasPermission(user, 'client', 'read', knex)) {
    return permissionError('Permission denied: Cannot read clients');
  }
  if (!await hasPermission(user, 'client', 'update', knex)) {
    return permissionError('Permission denied: Cannot update clients');
  }
  if (sourceProjectId && !await hasPermission(user, 'project', 'read', knex)) {
    return permissionError('Permission denied: Cannot read project');
  }

  const authorized = await withTransaction(knex, async (trx: Knex.Transaction) => {
    const redactedFields = await authorizeProjectClientQuickView(
      trx, tenant, user as IUserWithRoles, clientId, sourceProjectId,
    );
    if (!redactedFields) return null;
    const canUpdate = await createClientAccessDecider(trx, tenant, user as IUserWithRoles, 'update');
    const update = await canUpdate({ client_id: clientId });
    if (!update.allowed) throw new QuickViewAccessDenied('Permission denied: Cannot update clients');
    const fields = [...redactedFields, ...update.redactedFields];
    const current = await tenantScopedTable(trx, 'clients', tenant)
      .where({ client_id: clientId })
      .first<Pick<IClient, 'properties'>>('properties');
    if (!current) return null;

    const restricted = findRestrictedClientPatchField(updateData, current, fields);
    if (restricted) return { kind: 'restricted', field: restricted } as const;

    const safePatch = { ...updateData } as Record<string, unknown>;
    delete safePatch.properties;
    if (isClientPropertyObject(updateData.properties)) {
      const stored = current.properties ?? {};
      const properties = filterQuickViewProperties(updateData.properties, stored, fields);
      delete properties.primary_contact_name;
      const requested = updateData.properties.primary_contact_id;
      delete properties.primary_contact_id;
      // An omitted or unchanged assignment never depends on the old contact still being active.
      if (Object.hasOwn(updateData.properties, 'primary_contact_id') && requested !== stored.primary_contact_id) {
        if (typeof requested !== 'string'
          || PRIMARY_CONTACT_FIELDS.some((field) => isClientQuickViewFieldHidden(fields, field))
          || !await hasPermission(user, 'contact', 'read', trx)) {
          return { kind: 'invalidContact' } as const;
        }
        const storedContact = typeof stored.primary_contact_id === 'string' ? stored.primary_contact_id : '';
        const contactToValidate = requested || storedContact;
        const [selected] = contactToValidate
          ? await loadQuickViewContacts(trx, tenant, user, clientId, fields, [contactToValidate])
          : [];
        if (contactToValidate && !selected) return { kind: 'invalidContact' } as const;
        properties.primary_contact_id = requested;
        properties.primary_contact_name = requested ? selected?.full_name ?? '' : '';
      }
      if (Object.keys(properties).length) safePatch.properties = properties;
    }
    return { kind: 'patch', safePatch } as const;
  }).catch((error: unknown) => {
    if (error instanceof QuickViewAccessDenied) return error;
    throw error;
  });
  if (!authorized) return null;
  if (authorized instanceof QuickViewAccessDenied) return permissionError(authorized.message);
  if (authorized.kind === 'restricted') return restrictedQuickViewFieldError(authorized.field);
  if (authorized.kind === 'invalidContact') return actionError('Select an active contact you can access for this client.');

  const { safePatch } = authorized;
  for (const field of CLIENT_QUICK_VIEW_READ_ONLY_FIELDS) delete safePatch[field];
  const updateResult = await updateClient(
    clientId, safePatch as Partial<Omit<IClient, 'account_manager_full_name'>>,
  );
  if (!updateResult || typeof updateResult !== 'object' || !('client_id' in updateResult)) {
    return updateResult as ActionMessageError | ActionPermissionError | null;
  }

  // Reload through the read boundary: neither the mutation's full row nor hidden
  // fields from it become part of this browser action response.
  return getProjectClientQuickView(clientId, sourceProjectId).catch((error: unknown) => {
    if (error instanceof QuickViewAccessDenied) return permissionError(error.message);
    throw error;
  });
});

async function authorizeProjectClientQuickView(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  clientId: string,
  sourceProjectId?: string,
): Promise<string[] | null> {
  const clientScope = await createClientScopeContext(trx, tenant, user);
  if (!await clientScope.permits('client', clientId)) return null;

  if (sourceProjectId) {
    const project = await loadAuthorizedProjectRow(trx, tenant, user, sourceProjectId);
    if (!project || project.client_id !== clientId || !project.client_name) {
      throw new QuickViewAccessDenied('Permission denied: Cannot read project client');
    }
  }

  const identity = await tenantScopedTable(trx, 'clients', tenant)
    .where({ client_id: clientId })
    .first<{ client_id: string }>('client_id');
  if (!identity) return null;
  const decide = await createClientReadDecider(trx, tenant, user);
  const result = await decide(identity);
  if (!result.allowed || isClientQuickViewFieldHidden(result.redactedFields, 'client_id')) {
    throw new QuickViewAccessDenied('Permission denied: Cannot read clients');
  }
  return result.redactedFields;
}

export const getProjects = withAuth(async (user, { tenant }): Promise<IProject[] | ActionPermissionError> => {
    try {
        const { knex } = await createTenantKnex();

        const denied = await checkPermission(user, 'project', 'read', knex);
        if (denied) return denied;

        const list = await withTransaction(knex, async (trx: Knex.Transaction) => {
            const rows = await tenantScopedTable(trx, 'projects', tenant)
                .select<IProject[]>('project_id', 'assigned_to', 'client_id')
                .orderBy('created_at', 'desc').orderBy('project_number', 'desc');
            return loadProjectListRows(trx, tenant, user, rows);
        });

        return finishProjectListRows(tenant, list);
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

function uniqueProjectIds(projectIds: string[]): string[] {
    return Array.from(new Set(projectIds.filter((id) => typeof id === 'string' && id.length > 0)));
}

/** Read rows only after deciding access from identity columns; each projection is fetched under its own redaction set. */
async function loadDecisionAwareProjectRows(
    trx: Knex.Transaction,
    tenant: string,
    user: IUserWithRoles,
    identityRows: IProject[],
    callerRedactions?: Record<string, string[]>,
    allowed?: Awaited<ReturnType<typeof decideAuthorizedProjects<IProject>>>,
): Promise<IProject[]> {
    allowed ??= await decideAuthorizedProjects(trx, tenant, user, identityRows);
    return loadProjectRowsByDecision({
        identities: identityRows,
        decisions: allowed.map(({ project, redactedFields }) => ({ project, redactedFields, allowed: true })),
        callerRedactions,
        loadUnmasked: (ids) => ProjectModel.getByIds(trx, tenant, ids),
        loadMasked: (ids, fields) => ProjectModel.getMaskedByIds(trx, tenant, ids, fields),
    });
}

async function loadProjectListRows(
    trx: Knex.Transaction, tenant: string, user: IUserWithRoles, identities: IProject[],
    callerRedactions?: Record<string, string[]>,
) {
    const decisions = await decideAuthorizedProjects(trx, tenant, user, identities);
    const rows = await loadDecisionAwareProjectRows(trx, tenant, user, identities, callerRedactions, decisions);
    await projectAssignedContacts(trx, tenant, user, rows);

    const fieldsById = new Map(decisions.map(({ project, redactedFields }) => [
        project.project_id, [...redactedFields, ...(callerRedactions?.[project.project_id] ?? [])],
    ]));
    const logoRows = rows.filter(project => {
        if (!project.client_id || !project.client_name) return false;
        const fields = fieldsById.get(project.project_id) ?? ['*'];
        return !isProjectReadFieldHidden(fields, 'client_logo_url')
            && !isClientQuickViewFieldHidden(fields, 'logoUrl');
    });
    const clientIds = [...new Set(logoRows.map(project => project.client_id))];
    const clients = clientIds.length ? await getAuthorizedProjectPickerClients(trx, tenant, user, clientIds) : [];
    return { rows, logoRows, clients, fieldsById };
}

async function finishProjectListRows(
    tenant: string, { rows, logoRows, clients }: Awaited<ReturnType<typeof loadProjectListRows>>,
): Promise<IProject[]> {
    const logos = new Map((await attachProjectPickerLogos(tenant, clients))
        .map(client => [client.client_id, client.logoUrl]));
    for (const project of logoRows) {
        const logo = logos.get(project.client_id);
        if (logo) project.client_logo_url = logo;
    }
    return withAssignedUsers(rows);
}

/** Single-record counterpart of the list loader; never returns a boolean-authorized raw row. */
async function loadAuthorizedProjectRow(
    trx: Knex.Transaction,
    tenant: string,
    user: IUserWithRoles,
    projectId: string
): Promise<IProject | null> {
    const identity = await tenantScopedTable(trx, 'projects', tenant)
        .where({ project_id: projectId })
        .first<IProject>('project_id', 'assigned_to', 'client_id');
    if (!identity) return null;
    const rows = await loadDecisionAwareProjectRows(trx, tenant, user, [identity]);
    return rows[0] ?? null;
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
        const byId = new Map(authorized.flatMap(({ project, redactedFields }) => {
            const projectId = projectReadProjection(project, redactedFields)?.project_id;
            return projectId ? [[projectId, redactedFields] as const] : [];
        }));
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

    const list = await withTransaction(knex, async (trx: Knex.Transaction) => {
        // Authorize on the identity columns, then read each redaction group with its hidden columns NULL in
        // the query. A caller's own redaction set is unioned with the kernel's, so a hint can only hide more.
        const identityRows = await tenantScopedTable(trx, 'projects', tenant)
            .whereIn('project_id', requestedIds)
            .select<IProject[]>('project_id', 'assigned_to', 'client_id');
        const identitiesById = new Map(identityRows.map((row) => [row.project_id, row] as const));
        const orderedIdentities = requestedIds.flatMap((id) => identitiesById.has(id) ? [identitiesById.get(id)!] : []);
        return loadProjectListRows(trx, tenant, user, orderedIdentities, callerRedactions);
    });

    const projects = await finishProjectListRows(tenant, list);
    const projectTags: Record<string, ITag[]> = {};
    if (projects.length > 0) {
        const tags = await findTagsByEntityIds(projects.map((project) => project.project_id), 'project');
        if (Array.isArray(tags)) {
            for (const tag of tags) {
                const [visible] = projectOwnTagRows([tag], list.fieldsById.get(tag.tagged_id) ?? []);
                if (visible) (projectTags[tag.tagged_id] ??= []).push(visible);
            }
        }
    }

    return { projects, metadata: { projectTags } };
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
    // Indexed project rows carry the outside keys the project is linked to, which not everyone may search by.
    const visibleIndex = restrictProjectLinkSearch(searchIndex, await canSearchProjectLinks(trx, tenant, user), 'si');
    const projects = tenantScopedDerivedTableSql(scopedDb, 'projects', 'p');
    const clients = tenantScopedDerivedTableSql(scopedDb, 'clients', 'c');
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
      FROM ${visibleIndex.sql}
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
      ...visibleIndex.bindings,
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
      redactions: string[];
      policy: ReturnType<typeof createRecordProjectionPolicy>;
    }>();
    candidateProjects.forEach((project, index) => {
      const decision = decisions[index];
      if (!decision?.allowed || !project.project_id) return;
      const redactions = decision.redactedFields ?? [];
      if (!projectReadProjection(project, redactions)?.project_id) return;
      const key = JSON.stringify(redactions);
      let projection = projectionsByRedaction.get(key);
      if (!projection) {
        projection = {
          ids: [],
          redactions,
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
      projections.flatMap(({ ids, redactions, policy }) => {
        if (!policy.readable(field, source)) return ids;
        if (redactions.length === 0) return [];
        if (source === PROJECT_RECORD_SOURCE) {
          return isProjectReadFieldHidden(redactions, field) || projectRestrictedFields([field], redactions).length > 0 ? ids : [];
        }
        const childResource = source === PROJECT_PHASE_RECORD_SOURCE ? 'project_phases' : 'project_tasks';
        return isProjectChildFieldRedacted(redactions, childResource, field) ? ids : [];
      });
    const hiddenProjectNumberIds = hiddenIds('project_number');
    const hiddenTaskIds = hiddenIds('task_id', PROJECT_TASK_RECORD_SOURCE);
    const commentProjectIds = canReadComments ? projections.flatMap(({ ids, redactions, policy }) =>
      canReadTaskCommentSources(policy) && !isProjectChildFieldRedacted(redactions, 'project_task_comments', 'body') ? ids : [],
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
            -- Outside keys have no source column; visibleIndex has already withheld them from those who may not see links.
            CASE WHEN si.object_type = 'project'
              THEN concat_ws(' | ', nullif(trim(${clientName.sql}), ''), nullif(trim(${projectNumber.sql}), ''), nullif(btrim(si.metadata->>'externalIdentifier'), ''))
              ELSE ${projectTitle.sql}
            END AS effective_subtitle,
            CASE si.object_type
              WHEN 'project' THEN ${projectBody.sql}
              WHEN 'project_phase' THEN ${phaseBody.sql}
              WHEN 'project_task' THEN ${taskBody.sql}
              ELSE si.body
            END AS effective_body
          FROM ${visibleIndex.sql}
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
      ...visibleIndex.bindings,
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
    return await loadProjectsWithPhases(knex, tenant, user);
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
            return found ? projectReadableRecord('phase', found, decision.redactedFields) : found;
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
        [await ProjectModel.getByIdRecord(trx, tenant, projectId)] :
        await ProjectModel.getAllRecords(trx, tenant, true);

      const validProjects = projects.filter((p): p is NonNullable<typeof p> => p !== null);
      const authorizeProjectRead = await createProjectReadAuthorizer(trx, tenant, user as IUserWithRoles);
      const projectDecisions = await Promise.all(validProjects.map((project) => authorizeProjectRead(project)));
      const authorizedProjects = validProjects.flatMap((originalProject, index) => {
        const readDecision = projectDecisions[index];
        const projectedProject = readDecision.allowed ? projectReadProjection(originalProject, readDecision.redactedFields) : null;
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
          const [rawPhases, statusMappings] = await Promise.all([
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

          const phases = rawPhases.flatMap((phase) => {
            const row = projectReadableRecord('phase', phase, readDecision.redactedFields);
            return row ? [row] : [];
          });
          // Resolve effective statuses per phase (phase-specific overrides when present,
          // else project-level defaults) so the status IDs surfaced in the tree match the
          // IDs the kanban will render for each phase.
          const phaseStatuses = await Promise.all(
            phases.map((phase) =>
              resolvePhaseStatusesInternal(trx, tenant, projectId, phase.phase_id, readDecision.redactedFields)
            )
          );

          const policy = createRecordProjectionPolicy(readDecision.redactedFields, PROJECT_RECORD_SOURCE);
          if (!policy.readable('project_id', PROJECT_RECORD_SOURCE)) return null;
          const phaseNameRestricted = isProjectChildFieldRedacted(readDecision.redactedFields, 'project_phases', 'phase_name');
          const statusNameRestricted =
            isProjectChildFieldRedacted(readDecision.redactedFields, 'project_status_mappings', 'project_status_mapping_id')
            || isProjectChildFieldRedacted(readDecision.redactedFields, 'project_status_mappings', 'custom_name')
            || isProjectChildFieldRedacted(readDecision.redactedFields, 'statuses', 'name')
            || isProjectChildFieldRedacted(readDecision.redactedFields, 'standard_statuses', 'name');
          return {
            label: projectedProject.project_name ?? '',
            value: projectId,
            type: 'project' as const,
            children: phaseNameRestricted ? [] : phases.flatMap((phase, phaseIndex) => {
              const visible = policy.project(phase, PROJECT_PHASE_RECORD_SOURCE);
              if (!visible?.phase_id) return [];
              return [{
                label: visible.phase_name ?? '',
                value: visible.phase_id,
                type: 'phase' as const,
                children: statusNameRestricted ? [] : phaseStatuses[phaseIndex].flatMap(status => {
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

            const phase = await ProjectModel.addPhase(trx, tenant, phaseWithDefaults as Omit<IProjectPhase, 'phase_id' | 'created_at' | 'updated_at' | 'tenant'>);
            return projectFamilyRow('phase', phase, updateDecision.redactedFields);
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
            const project = await loadAuthorizedProjectRow(trx, tenant, user, projectId);
            if (project) await projectAssignedContacts(trx, tenant, user, [project]);
            return project;
        });
    } catch (error) {
        console.error('Error fetching project:', error);
        throw error;
    }
});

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

            await assertProjectCreateAllowed(trx, tenant, user as IUserWithRoles, {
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
            if ((await getAuthorizedProjectPickerClients(trx, tenant, user, [validatedData.client_id])).length === 0) {
                throw new Error('Permission denied: Cannot select this project client');
            }
            if (validatedData.contact_name_id &&
                !(await loadQuickViewContacts(trx, tenant, user, validatedData.client_id, [], [validatedData.contact_name_id])).length) {
                throw new Error('Permission denied: Cannot select this project contact');
            }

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

            const responseDecision = await decideProjectResponseProjection(trx, tenant, user as IUserWithRoles, newProject);
            const projected = responseDecision.allowed
                ? projectReadProjection(newProject, responseDecision.redactedFields)
                : null;
            const enrichedProject = projected
                ? projectReadProjection((await ProjectModel.enrichDisplayData(trx, tenant, [projected]))[0], responseDecision.redactedFields)
                : null;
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
                            projectId: newProject.project_id,
                            createdByUserId: user.user_id,
                            createdAt,
                        }),
                    });
                }, `PROJECT_CREATED tenant=${tenant} project=${newProject.project_id}`);
            }
            // Gates nothing: a caller who may create but not read the row gets no fields, and the row stays.
            return (enrichedProject ?? {}) as IProject;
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

async function authorizeProjectEdit(
    trx: Knex.Transaction, tenant: string, user: IUserWithRoles, projectId: string, lockForUpdate = false,
) {
    const { project, redactedFields: fields } = await assertProjectActionAllowed(
        trx, tenant, user, projectId, 'update', undefined, lockForUpdate,
    );
    if (!projectReadProjection(project, fields)) {
        throw new Error('Permission denied: Cannot update project');
    }
    return { project, fields };
}

async function canEditCurrentProjectContact(
    trx: Knex.Transaction, tenant: string, user: IUserWithRoles,
    assignedContactId: IProject['contact_name_id'], lock: boolean,
): Promise<boolean> {
    if (!assignedContactId) return true;
    const [contact] = await loadReadableContactOptions(trx, tenant, user, { assignedContactIds: [assignedContactId], includeInactive: true, lock });
    return Boolean(contact);
}

function projectContactReassignmentRestricted() {
    return actionError(
        'No project changes were saved. Ask someone who can edit the project contact to reassign the project.',
        'projects:errors.project.contactReassignmentRestricted',
    );
}

export const getProjectEditAccess = withAuth(async (
    user, { tenant }, projectId: string,
): Promise<{ restrictedFields: string[] } | ProjectActionError> => {
    const { knex } = await createTenantKnex();
    const denied = await checkPermission(user, 'project', 'update', knex)
        ?? await checkPermission(user, 'project', 'read', knex);
    if (denied) return denied;

    try {
        return await withTransaction(knex, async (trx: Knex.Transaction) => {
            const { project, fields } = await authorizeProjectEdit(trx, tenant, user, projectId);
            const restrictedFields = projectRestrictedFields(Object.keys(updateProjectSchema.shape), fields);
            if (!restrictedFields.includes('contact_name_id')
                && !await canEditCurrentProjectContact(trx, tenant, user, project.contact_name_id, false)) {
                restrictedFields.push('contact_name_id');
            }
            return { restrictedFields };
        });
    } catch (error) {
        const expected = projectActionErrorFrom(error);
        if (expected) return expected;
        throw error;
    }
});

export const updateProject = withAuth(async (
    user, { tenant }, projectId: string, projectData: Partial<IProject>, statusChanges?: ProjectStatusChanges,
): Promise<ProjectUpdateResult | ProjectActionError> => {
    try {
        // Remove tenant field if present in projectData
        const { tenant: tenantField, ...safeProjectData } = projectData;

        const { knex } = await createTenantKnex();

        const denied = await checkPermission(user, 'project', 'update', knex);
        if (denied) return denied;
        const readDenied = await checkPermission(user, 'project', 'read', knex);
        if (readDenied) return readDenied;

        const { beforeProject, updatedProject, billingCloseResult, activeStagingClaims, validatedData, responseFields, responseContact } = await withTransaction(knex, async (trx: Knex.Transaction) => {
            const { project: beforeProject, fields } =
                await authorizeProjectEdit(trx, tenant, user, projectId, true);
            const restricted = projectRestrictedFields(Object.keys(safeProjectData), fields);
            if (restricted.length > 0) {
                const fieldNames = restricted.join(', ');
                throw actionError(
                    `No project changes were saved. Your permissions restrict these fields (${fieldNames}). Reopen the editor to refresh your access.`,
                    'projects:errors.project.restrictedFields',
                    { fields: fieldNames },
                );
            }

            const validatedData = updateProjectSchema.parse(safeProjectData);
            assertProjectFieldsWritable(fields, Object.keys(validatedData));
            const candidateDecision = await assertProjectCandidateAllowed(trx, tenant, {
                action: 'update', user, project: beforeProject, patch: validatedData,
            });
            if (candidateDecision) assertProjectFieldsWritable(candidateDecision.redactedFields, Object.keys(validatedData));
            const clientId = validatedData.client_id ?? beforeProject.client_id;
            const clientChanged = clientId !== beforeProject.client_id;
            const contactChanged = validatedData.contact_name_id !== undefined
                && validatedData.contact_name_id !== beforeProject.contact_name_id;
            const contactId = validatedData.contact_name_id === undefined
                ? beforeProject.contact_name_id
                : validatedData.contact_name_id;
            const canEditContact = !(contactChanged || clientChanged) || await canEditCurrentProjectContact(
                trx, tenant, user, beforeProject.contact_name_id, true,
            );
            if (contactChanged && !canEditContact) throw projectContactReassignmentRestricted();

            if (clientChanged || (contactChanged && contactId)) {
                const destination = await getAuthorizedProjectPickerClients(trx, tenant, user, [clientId]);
                if (destination.length === 0) {
                    throw new Error('Permission denied: Cannot select this project client');
                }
            }
            if ((clientChanged || contactChanged) && contactId) {
                // Serialize project edits and check the effective pair, including a contact hidden from the editor.
                const member = await tenantScopedTable(trx, 'contacts', tenant)
                    .where({ contact_name_id: contactId, client_id: clientId })
                    .forShare()
                    .first('contact_name_id');
                const canSelectContact = !contactChanged || (await loadQuickViewContacts(trx, tenant, user, clientId, [], [contactId])).length > 0;
                if (!member || !canSelectContact) {
                    if (!canEditContact || projectRestrictedFields(['contact_name_id'], fields).length > 0) {
                        throw projectContactReassignmentRestricted();
                    }
                    throw actionError(
                        'Clear the project contact or select an active contact you can access for the selected client.',
                        'projects:errors.project.contactClientMismatch',
                    );
                }
            }
            let project = beforeProject;
            if (Object.keys(validatedData).length > 0) {
                project = await ProjectModel.update(trx, tenant, projectId, validatedData);
            }

            const updatedDecision = await assertProjectRecordActionAllowed(trx, tenant, user, project, 'update');
            const responseFields = [...new Set([
                ...fields,
                ...(candidateDecision?.redactedFields ?? []),
                ...updatedDecision.redactedFields,
            ])];
            const projected = projectReadProjection(project, responseFields);
            if (!projected) {
                throw new Error('Permission denied: Cannot update project');
            }
            if (statusChanges !== undefined) {
                await applyProjectStatusChanges(trx, tenant, projectId, statusChanges, user.user_id, responseFields);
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
            const [responseContact] = projected.client_id && projected.contact_name_id
                ? await loadQuickViewContacts(trx, tenant, user, projected.client_id, [], [projected.contact_name_id])
                : [];
            if (projected.contact_name_id && !responseContact) {
                responseFields.push('contact_name_id', 'contact_name');
            }
            return { beforeProject, updatedProject: project, billingCloseResult, activeStagingClaims, validatedData, responseFields, responseContact };
        });

        // If assigned_to was updated, fetch the full user details and publish event
        if ('assigned_to' in validatedData && beforeProject.assigned_to !== updatedProject.assigned_to) {
            if (updatedProject.assigned_to) {
                const assignedUser = await findUserById(updatedProject.assigned_to);
                updatedProject.assigned_user = assignedUser ? { ...projectUserForPicker(assignedUser), roles: [] } : null;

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
        return projectReadProjection({
            ...updatedProject,
            ...(responseContact ? { contact_name: responseContact.full_name } : {}),
            ...(validatedData.contact_name_id === null ? { contact_name: null } : {}),
            ...(activeStagingClaims > 0 ? { active_staging_claims: activeStagingClaims } : {}),
            ...(billingCloseResult === undefined ? {} : {
                deposit_reconciliation_needed: depositReconciliationNeeded,
                products_moved_to_hold: billingCloseResult?.productsMovedToHold ?? 0,
            }),
        }, responseFields)!;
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
    clients: ClientPickerOption[];
}> => {
    try {
        const { knex } = await createTenantKnex();

        const denied = await checkPermission(user, 'project', 'read', knex);
        if (denied) return denied;

        return await withTransaction(knex, async (trx: Knex.Transaction) => {
            const { projectRedactions, ...detail } = await readProjectDetail(trx, tenant, user as IUserWithRoles, projectId);
            const [phases, statuses, users] = await Promise.all([
                ProjectModel.getPhases(trx, tenant, projectId),
                resolvePhaseStatusesInternal(trx, tenant, projectId, null, projectRedactions),
                getAllUsersBasic().then((users) => users.map(user => ({ ...projectUserForPicker(user), roles: [] })))
            ]);
            return { ...detail, phases: projectFamilyRows('phase', phases, projectRedactions), statuses, users, clients: await loadProjectDetailClient(trx, tenant, user, detail.project) };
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

async function loadProjectDetailClient(
    trx: Knex.Transaction, tenant: string, user: IUserWithRoles, project: IProject,
): Promise<ClientPickerOption[]> {
    const { client_id, client_name } = project;
    if (!client_id || !client_name) return [];
    const clients = await getAuthorizedProjectPickerClients(trx, tenant, user, [client_id]);
    return clients.map(({ client }) => client);
}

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
    const { decision } = await readProjectRecord(trx, tenant, user as IUserWithRoles, projectId);
    if (phaseId && await resolveProjectIdForPhase(trx, tenant, phaseId) !== projectId) return [];
    return resolvePhaseStatusesInternal(trx, tenant, projectId, phaseId, decision.redactedFields);
}

// Resolve the effective statuses for a single phase (or the project defaults
// when phaseId is null). The caller is responsible for having verified read
// permission on the project within `trx`, so this can be looped over many
// phases inside a single transaction without repeating the permission checks.
async function resolvePhaseStatusesInternal(
    trx: Knex.Transaction,
    tenant: string,
    projectId: string,
    phaseId?: string | null,
    redactedFields: readonly string[] = [],
): Promise<ProjectStatus[]> {
    const statusMappings = await ProjectModel.getEffectiveStatusMappings(trx, tenant, projectId, phaseId);
    if (!statusMappings || statusMappings.length === 0) {
        console.warn(`No status mappings found for project ${projectId}`);
        return [];
    }

    const { standardMap, customMap } = await fetchStatusesForMappings(trx, tenant, statusMappings);
    return projectStatusRows(mapStatusMappingsToStatuses(statusMappings, standardMap, customMap), redactedFields);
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

function projectChildRows<T extends object>(
    rows: readonly T[], resource: string, identityFields: readonly string[], redactedFields: readonly string[],
): T[] {
    if (!redactedFields.length) return [...rows];
    if (identityFields.some(field => isProjectChildFieldRedacted(redactedFields, resource, field))) return [];
    const resourceAssigneeHidden = resource === 'task_resources' &&
        (isProjectChildFieldRedacted(redactedFields, resource, 'additional_user_id')
            || isReadFieldHidden(redactedFields, ['users.first_name', 'users.last_name']));
    return rows.map(row => Object.fromEntries(Object.entries(row).filter(([field]) =>
        !isProjectChildFieldRedacted(redactedFields, resource, field)
        && !(resourceAssigneeHidden && (field === 'first_name' || field === 'last_name'))
    )) as T);
}

function projectStatusRows(statuses: ProjectStatus[], redactedFields: readonly string[]): ProjectStatus[] {
    if (redactedFields.length === 0) return statuses;
    return statuses.flatMap((status) => {
        const source = status.is_standard ? 'standard_statuses' : 'statuses';
        const mapping = 'project_status_mappings';
        if (isProjectChildFieldRedacted(redactedFields, mapping, 'project_status_mapping_id')
            || isProjectChildFieldRedacted(redactedFields, mapping, 'status_id')
            || isProjectChildFieldRedacted(redactedFields, source, 'status_id')) return [];
        const projected = Object.fromEntries(Object.entries(status).filter(([key]) =>
            !isProjectChildFieldRedacted(redactedFields, source, key)
            && !isProjectChildFieldRedacted(redactedFields, mapping, key)
        ));
        return [projected as ProjectStatus];
    });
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
    clients: ClientPickerOption[];
}> => {
    try {
        const { knex } = await createTenantKnex();

        const denied = await checkPermission(user, 'project', 'read', knex);
        if (denied) return denied;

        return await withTransaction(knex, async (trx: Knex.Transaction) => {
            const { projectRedactions, ...detail } = await readProjectDetail(trx, tenant, user as IUserWithRoles, projectId);
            const showChecklist = !isRecordFieldHidden('task', 'checklist_items', projectRedactions);
            const showResources = !isRecordFieldHidden('task', 'resources', projectRedactions);
            const [phases, rawTasks, checklistItemsMap, ticketLinksMap, taskResourcesMap, statuses, users] = await Promise.all([
                ProjectModel.getPhases(trx, tenant, projectId),
                ProjectTaskModel.getTasks(trx, tenant, projectId),
                showChecklist ? ProjectTaskModel.getAllTaskChecklistItems(trx, tenant, projectId) : undefined,
                ProjectTaskModel.getAllTaskTicketLinks(trx, tenant, projectId),
                showResources ? ProjectTaskModel.getAllTaskResources(trx, tenant, projectId) : undefined,
                resolvePhaseStatusesInternal(trx, tenant, projectId, null, projectRedactions),
                getAllUsersBasic().then((users) => users.map(user => ({ ...projectUserForPicker(user), roles: [] })))
            ]);

            const visibleChecklists = checklistItemsMap
                ? projectChecklistItemsByTask(Object.values(checklistItemsMap).flat(), projectRedactions)
                : {};
            const tasks = projectFamilyRows('task', rawTasks, projectRedactions).map(task => ({
                ...task,
                ...(showChecklist && { checklist_items: visibleChecklists[task.task_id] || [] }),
                ...(showResources && {
                    resources: projectTaskRelationRows(taskResourcesMap?.[task.task_id] || [], projectRedactions, 'task_resources'),
                }),
            }));
            const visibleTaskIds = new Set(tasks.map(task => task.task_id));
            const ticketLinks = Object.values(ticketLinksMap)
                .flat()
                .filter(link => link.task_id && visibleTaskIds.has(link.task_id));
            const allowedTicketIds = await filterAuthorizedTicketIds(
                trx, tenant, user as IUserWithRoles, ticketLinks.map(link => link.ticket_id)
            );

            return {
                ...detail,
                phases: projectFamilyRows('phase', phases, projectRedactions),
                tasks,
                ticketLinks: projectTaskRelationRows(
                    ticketLinks.map(link => applyTicketLinkRestriction(link, allowedTicketIds)),
                    projectRedactions,
                    'project_ticket_links',
                ),
                statuses,
                users,
                clients: await loadProjectDetailClient(trx, tenant, user, detail.project),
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
            const { decision } = await readProjectRecord(trx, tenant, user as IUserWithRoles, projectId);
            const phases = projectFamilyRows('phase', await ProjectModel.getPhases(trx, tenant, projectId), decision.redactedFields);
            return resolveAllPhaseStatusesInternal(trx, tenant, projectId, phases, decision.redactedFields);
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
    phases: IProjectPhase[],
    redactedFields: readonly string[],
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
        result[phase.phase_id] = projectStatusRows(mapStatusMappingsToStatuses(mappings, standardMap, customMap), redactedFields);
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
            const status = await ProjectModel.addStatusToProject(trx, tenant, projectId, statusData);
            return projectChildRows([status], 'statuses', ['status_id'], updateDecision.redactedFields)[0];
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
                assertProjectChildFieldsWritable(decision.redactedFields, 'statuses', ['status_id', ...Object.keys(statusData)]);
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
