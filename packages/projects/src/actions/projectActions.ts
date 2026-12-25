'use server';

import { isMspPrincipalUserType } from '@alga-psa/types';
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
  ITaskChecklistItem,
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
import { createProjectSchema, updateProjectSchema, projectPhaseSchema } from '../schemas/project.schemas';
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
import { attachDisplayTags } from '@alga-psa/tags/lib/displayTags';
import { deleteEntityTags, deleteEntitiesTags } from '@alga-psa/tags/lib/tagCleanup';
import { actionError, isActionMessageError, isActionPermissionError, permissionError } from '@alga-psa/ui/lib/errorHandling';
import type { ActionMessageError, ActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import type { ITag } from '@alga-psa/types';
import TagMapping from '@alga-psa/tags/models/tagMapping';
import { filterAuthorizedTicketIds } from './projectTaskActions';
import { applyTicketLinkRestriction } from '../lib/taskTicketMapping';
import { revalidatePath } from 'next/cache';
import { assertProjectCreateAllowed, assertProjectMutationAllowed, createProjectActionDecider, createClientReadDecider, createProjectReadAuthorizer, createProjectReadDecider } from '../lib/projectReadAuthorization';
import { loadProjectRowsByDecision, projectPickerProjection, projectReadProjection, projectRestrictedFields } from '../lib/projectListProjection';
import { countActiveStockClaims } from '@alga-psa/inventory/lib/staging';
import { isClientQuickViewFieldHidden, isClientLocationFieldHidden, isClientLocationFieldWriteRestricted, isClientLocationResourceHidden, isContactIdentityHidden, isClientPropertyObject, hasHiddenClientProperty, projectClientQuickViewProperties } from '@alga-psa/authorization/clientFieldRedaction';
import { createClientAccessDecider, createContactReadDecider } from '@alga-psa/authorization/clientReadAuthorization';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { resolveResourceSurface } from '@alga-psa/authorization/recordCreateAuthorization';
import { isReadFieldHidden, isRecordFieldHidden, projectReadableRecord } from '@alga-psa/authorization/recordProjection';
import { authorizeReadableAssets, createAssetReadContext } from '@alga-psa/authorization/assetReadAuthorization';
import { isFieldHiddenByRedaction } from '@alga-psa/authorization/redaction';
import { loadHolderEquipment } from '@alga-psa/shared/models/holderEquipmentModel';
import { projectFamilyRows } from '../lib/projectFamilyProjection';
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
const PROJECT_LIST_SEARCH_TYPES = ['project', 'project_phase', 'project_task', 'project_task_comment'] as const;

const EXPECTED_PROJECT_ACTION_ERROR_PREFIXES = [
    'No projects available with valid phases',
    'No projects found',
    'Phase not found',
    'Project not found',
    'Project phase not found',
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
        if (error.message.includes('not found')) {
            return 'Project not found';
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

  const decide = await createProjectReadDecider(trx, tenant, user);
  const decisions = await Promise.all(projects.map((project) => decide(project)));
  return projects.flatMap((project, index) =>
    decisions[index].allowed ? [{ project, redactedFields: decisions[index].redactedFields }] : []
  );
}

async function filterAuthorizedProjects<T extends Partial<IProject>>(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  projects: T[]
): Promise<T[]> {
  if (projects.length === 0) {
    return [];
  }

  const authorized = await decideAuthorizedProjects(trx, tenant, user, projects);
  return authorized.flatMap(({ project, redactedFields }) => {
    const readable = projectReadableRecord('project', project, redactedFields);
    return readable ? [readable] : [];
  });
}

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
  if (!await authorizeProjectRead(project)) {
    throw new Error('Permission denied: Cannot read project');
  }

  return project;
}

async function assertProjectReadableWithRedactions(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  projectId: string
): Promise<string[]> {
  let project: IProject;
  try {
    project = await assertProjectReadAllowed(trx, tenant, user, projectId);
  } catch (error) {
    if (error instanceof Error && error.message.includes('Permission denied')) {
      throw new Error('Permission denied by record authorization: Cannot read project');
    }
    throw error;
  }
  const [decided] = await decideAuthorizedProjects(trx, tenant, user, [project]);
  if (!decided || !projectReadableRecord('project', project, decided.redactedFields)) {
    throw new Error('Permission denied by record authorization: Cannot read project');
  }
  return decided.redactedFields;
}

function readableProjectDetail<Contact, AssignedUser>(
  project: IProject,
  contact: Contact,
  assignedUser: AssignedUser,
  redactedFields: readonly string[]
): { project: IProject; contact: Contact | undefined; assignedUser: AssignedUser | null } {
  const readable = projectReadProjection(project, redactedFields);
  if (!readable) throw new Error('Permission denied: Cannot read project');
  return {
    project: readable,
    contact: isRecordFieldHidden('project', 'contact_name', redactedFields) ? undefined : contact,
    assignedUser: isRecordFieldHidden('project', 'assigned_user_name', redactedFields) ? null : assignedUser,
  };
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
export const getProjectTableClients = withAuth(async (user, { tenant }, ids: string[]): Promise<ProjectPickerClient[]> => {
  if (!ids.length) return [];
  return loadProjectPickerClients(tenant, user, ids);
});

async function loadProjectPickerClients(tenant: string, user: IUserWithRoles, ids?: string[]): Promise<ProjectPickerClient[]> {
  const { knex } = await createTenantKnex();
  const clients = await withTransaction(knex, (trx: Knex.Transaction) =>
    getAuthorizedProjectPickerClients(trx, tenant, user, ids));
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
  const logoEligibleIds = clients
    .filter(({ redactedFields }) => !isClientQuickViewFieldHidden(redactedFields, 'logoUrl'))
    .map(({ client }) => client.client_id);
  const logoUrlsMap = logoEligibleIds.length > 0
    ? await getClientLogoUrlsBatch(logoEligibleIds, tenant)
    : new Map<string, string | null>();

  return clients.map(({ client, redactedFields }) => ({
    ...client,
    logoUrl: isClientQuickViewFieldHidden(redactedFields, 'logoUrl') ? null : logoUrlsMap.get(client.client_id) ?? null,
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
    return !isClientQuickViewFieldHidden(fields, 'tags') && !isClientQuickViewFieldHidden(fields, 'displayTags');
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
    } else if (isClientQuickViewFieldHidden(fields, field)) {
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

export interface ClientQuickViewContactOption {
  contact_name_id: string;
  full_name: string;
  email: string | null;
  client_id: string;
  is_inactive: boolean;
  isDefault?: true;
}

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
  if (PRIMARY_CONTACT_FIELDS.some((field) => isClientQuickViewFieldHidden(clientFields, field))
    || !await hasPermission(user, 'contact', 'read', trx)) return [];

  const scope = await createClientScopeContext(trx, tenant, user);
  const facade = tenantDb(trx, tenant);
  const query = facade.table('contacts')
    .where('contacts.client_id', clientId)
    .whereRaw('coalesce(contacts.is_inactive, false) = false')
    .select<ClientQuickViewContactOption[]>(
      'contacts.contact_name_id', 'contacts.full_name', 'contacts.email',
      'contacts.client_id', 'contacts.is_inactive',
    )
    .orderBy('contacts.full_name', 'asc');
  facade.tenantJoin(query, 'clients', 'contacts.client_id', 'clients.client_id');
  (await scope.narrowing('client', 'clients')).apply(query);
  (await scope.narrowing('contact', 'contacts')).apply(query);
  if (ids) query.whereIn('contacts.contact_name_id', ids);

  const rows = await query as ClientQuickViewContactOption[];
  if (rows.length === 0) return [];
  const decide = await createContactReadDecider(trx, tenant, user);
  const options = await Promise.all(rows.map(async (row) => {
    const { allowed, redactedFields } = await decide(row);
    const hidden = (...aliases: string[]) => isReadFieldHidden(redactedFields, aliases.flatMap(
      (field) => [field, `contacts.${field}`, `contact.${field}`, `values.${field}`],
    ));
    if (!allowed || isContactIdentityHidden(redactedFields)) return null;
    return { ...row, email: hidden('email') ? null : row.email };
  }));
  return options.filter((option) => option !== null);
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
          // Project before traversal, so a parent display value cannot bypass masking via its children.
          return [{
            ...asset,
            ...(hidden('name') || hidden('asset_name') ? { asset_name: null } : {}),
            ...(hidden('asset_tag') ? { asset_tag: null } : {}),
            ...(hidden('asset_type') ? { asset_type: null } : {}),
            ...(hidden('serial_number') ? { serial_number: null } : {}),
            ...(hidden('status') || hidden('asset_status') ? { asset_status: null } : {}),
            ...(hidden('client_name') || isClientQuickViewFieldHidden(fields, 'client_name') ? { client_name: null } : {}),
            ...(hidden('checkout_note') ? { checkout_note: null } : {}),
            ...(hidden('expected_checkin_at') ? { expected_checkin_at: null } : {}),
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
      assets: equipment.assets.map((asset) => ({
        ...asset, holder_name: asset.holder_kind === 'location' ? holderName : asset.holder_name,
      })),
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
      .first<Pick<IClient, 'properties' | 'billing_contact_id' | 'billing_email'>>(
        'properties', 'billing_contact_id', 'billing_email',
      );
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
    return { kind: 'patch', billingFields: current, safePatch } as const;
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
  // updateClient historically treats omitted billing values as clears. This boundary
  // supplies the stored values so omitted or redacted billing fields stay unchanged.
  if (!Object.prototype.hasOwnProperty.call(safePatch, 'billing_contact_id')) {
    safePatch.billing_contact_id = authorized.billingFields.billing_contact_id ?? null;
  }
  if (!Object.prototype.hasOwnProperty.call(safePatch, 'billing_email')) {
    safePatch.billing_email = authorized.billingFields.billing_email ?? null;
  }

  const updateResult = await updateClient(clientId, safePatch as Partial<Omit<IClient, 'account_manager_full_name'>>);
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

        const projects = await withTransaction(knex, async (trx: Knex.Transaction) => {
            const rows = await tenantScopedTable(trx, 'projects', tenant)
                .select<IProject[]>('project_id', 'assigned_to', 'client_id')
                .orderBy('created_at', 'desc').orderBy('project_number', 'desc');
            return loadDecisionAwareProjectRows(trx, tenant, user as IUserWithRoles, rows);
        });

        return withAssignedUsers(projects);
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
        // Authorize on the identity columns, then read each redaction group with its hidden columns NULL in
        // the query. A caller's own redaction set is unioned with the kernel's, so a hint can only hide more.
        const identityRows = await tenantScopedTable(trx, 'projects', tenant)
            .whereIn('project_id', requestedIds)
            .select<IProject[]>('project_id', 'assigned_to', 'client_id');
        const identitiesById = new Map(identityRows.map((row) => [row.project_id, row] as const));
        const orderedIdentities = requestedIds.flatMap((id) => identitiesById.has(id) ? [identitiesById.get(id)!] : []);
        const filteredOrder = await loadDecisionAwareProjectRows(trx, tenant, user as IUserWithRoles, orderedIdentities, callerRedactions);

        const projectTags: Record<string, ITag[]> = {};
        if (filteredOrder.length > 0) {
            const tagRows = await TagMapping.getByEntities(trx, tenant, filteredOrder.map((project) => project.project_id), 'project');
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

        return { projects: withAssignedUsers(filteredOrder), metadata: { projectTags } };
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
    const scopedDb = tenantDb(trx, tenant);
    const searchIndex = tenantScopedDerivedTableSql(scopedDb, 'app_search_index', 'si');
    const projectTasks = tenantScopedDerivedTableSql(scopedDb, 'project_tasks', 'pt');
    const projectPhases = tenantScopedDerivedTableSql(scopedDb, 'project_phases', 'ph');
    const projectTaskCommentJoin = tenantJoinSubquerySql(
      scopedDb,
      trx,
      projectTasks.subquery,
      trx.raw('??::text', ['pt.task_id']),
      'si.parent_id',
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
    const result = await trx.raw<{ rows: Array<{ project_id: string }> }>(
      `
        WITH q AS (
          SELECT
            websearch_to_tsquery('english', ?) AS tsq,
            CASE WHEN ?::text IS NULL THEN NULL ELSE to_tsquery('english', ?::text) END AS prefix_tsq,
            ?::text AS raw,
            ?::text AS identifier,
            ?::text AS identifier_prefix,
            ?::boolean AS fuzzy_enabled
        ),
        matched AS (
          SELECT DISTINCT
            CASE
              WHEN si.object_type = 'project' THEN si.object_id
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
              si.search_vector @@ q.tsq
              OR (q.prefix_tsq IS NOT NULL AND si.search_vector @@ q.prefix_tsq)
              OR si.title ILIKE '%' || q.raw || '%'
              OR coalesce(si.subtitle, '') ILIKE '%' || q.raw || '%'
              OR (q.fuzzy_enabled AND si.title % q.raw)
              OR (q.fuzzy_enabled AND coalesce(si.subtitle, '') % q.raw)
              OR (
                q.identifier IS NOT NULL
                AND lower(coalesce(si.metadata->>'identifier', '')) = q.identifier
              )
              OR (
                q.identifier_prefix IS NOT NULL
                AND lower(coalesce(si.metadata->>'identifier', '')) LIKE q.identifier_prefix || '%'
              )
            )
        )
        SELECT project_id
        FROM matched
        WHERE project_id IS NOT NULL
      `,
      [
        rawSearch,
        prefixTsquery,
        prefixTsquery,
        rawSearch,
        identifier,
        identifierPrefix,
        !isFullNumber,
        ...searchIndex.bindings,
        ...projectTaskCommentJoin.bindings,
        ...projectPhaseJoin.bindings,
        [...PROJECT_LIST_SEARCH_TYPES],
        ['project:read'],
        user.user_id,
        isInternalUser,
        user.user_id,
        ...clientScopeBindings,
      ]
    );

    const projectIds = result.rows.map((row) => row.project_id);
    if (projectIds.length === 0) {
      return [];
    }

    const matchedProjects = await tenantScopedTable(trx, 'projects', tenant)
      .whereIn('project_id', projectIds)
      .select<IProject[]>('project_id', 'assigned_to', 'client_id');
    const authorizedProjects = await filterAuthorizedProjects(trx, tenant, user as IUserWithRoles, matchedProjects);
    const authorizedProjectIds = new Set(authorizedProjects.map((project) => project.project_id).filter(Boolean));

    return projectIds.filter((projectId) => authorizedProjectIds.has(projectId));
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
          .select('project_id', 'client_id', 'assigned_to')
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

      const allowed = await decideAuthorizedProjects(trx, tenant, user as IUserWithRoles, projects as IProject[]);
      const fieldsByProject = new Map(allowed.map(({ project, redactedFields }) => [project.project_id, redactedFields]));
      const authorizedProjects = await loadDecisionAwareProjectRows(
        trx, tenant, user as IUserWithRoles, projects as IProject[], undefined, allowed
      );
      for (const phase of phases) {
        const fields = fieldsByProject.get(phase.project_id);
        if (!fields) continue;
        const readable = projectReadableRecord('phase', phase, fields);
        if (!readable) continue;
        const list = phasesByProject.get(phase.project_id) || [];
        const phaseStatuses = statusesByScope.get(`${phase.project_id}:${phase.phase_id}`)
          || statusesByScope.get(`${phase.project_id}:__default__`)
          || [];
        list.push({
          phase_id: readable.phase_id,
          phase_name: readable.phase_name,
          wbs_code: readable.wbs_code,
          statuses: phaseStatuses,
        });
        phasesByProject.set(phase.project_id, list);
      }

      return authorizedProjects.map((p) => ({
        project_id: p.project_id,
        project_name: p.project_name,
        is_inactive: p.is_inactive,
        phases: phasesByProject.get(p.project_id) || [],
      }));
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
            const projectIdentity = await tenantScopedTable(trx, 'projects', tenant)
                .where({ project_id: projectId })
                .first<IProject>('project_id', 'assigned_to', 'client_id');
            if (!projectIdentity) return null;
            const [authorized] = await decideAuthorizedProjects(trx, tenant, user as IUserWithRoles, [projectIdentity]);
            if (!authorized || !projectReadableRecord('project', projectIdentity, authorized.redactedFields)) {
                throw new Error('Permission denied: Cannot read project');
            }
            const phase = await ProjectModel.getPhaseById(trx, tenant, phaseId);
            if (!phase) return null;
            return projectReadableRecord('phase', phase, authorized.redactedFields) as IProjectPhase | null;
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
      const query = tenantScopedTable(trx, 'projects', tenant)
        .select<IProject[]>('project_id', 'assigned_to', 'client_id')
        .orderBy('created_at', 'desc').orderBy('project_number', 'desc');
      if (projectId) query.where({ project_id: projectId });
      const identities = await query;
      const allowed = await decideAuthorizedProjects(trx, tenant, user as IUserWithRoles, identities);
      const fieldsByProject = new Map(allowed.map(({ project, redactedFields }) => [project.project_id, redactedFields]));
      const authorizedProjects = await loadDecisionAwareProjectRows(
        trx, tenant, user as IUserWithRoles, identities, undefined, allowed
      );

      if (authorizedProjects.length === 0) {
        return [];
      }

      const treeData = await Promise.all(authorizedProjects.map(async (project): Promise<{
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
          const [rawPhases, statusMappings] = await Promise.all([
            ProjectModel.getPhases(trx, tenant, project.project_id),
            ProjectModel.getProjectStatusMappings(trx, tenant, project.project_id)
          ]);

          const fields = fieldsByProject.get(project.project_id)!;
          const phases = rawPhases.flatMap((phase) => {
            const readable = projectReadableRecord('phase', phase, fields);
            return readable ? [readable] : [];
          });
          if (phases.length > 0 && (!statusMappings || statusMappings.length === 0)) {
            const standardStatuses = await ProjectModel.getStandardStatusesByType(trx, tenant, 'project_task');
            await Promise.all(standardStatuses.map((status): Promise<IProjectStatusMapping> =>
              ProjectModel.addProjectStatusMapping(trx, tenant, project.project_id, {
                standard_status_id: status.standard_status_id,
                is_standard: true,
                custom_name: null,
                display_order: status.display_order,
                is_visible: true,
              })
            ));
          }

          // Resolve effective statuses per phase (phase-specific overrides when present,
          // else project-level defaults) so the status IDs surfaced in the tree match the
          // IDs the kanban will render for each phase.
          const phaseStatuses = await Promise.all(
            phases.map((phase) =>
              getProjectTaskStatusesInternal(trx, tenant, project.project_id, user, phase.phase_id)
            )
          );

        return {
          label: project.project_name,
          value: project.project_id,
          type: 'project' as const,
          children: phases.map((phase, phaseIndex): {
            label: string;
            value: string;
            type: 'phase';
            children: {
              label: string;
              value: string;
              type: 'status';
            }[];
          } => ({
            label: phase.phase_name ?? '',
            value: phase.phase_id,
            type: 'phase' as const,
            children: phaseStatuses[phaseIndex].map((status): {
                label: string;
                value: string;
                type: 'status';
              } => ({
              label: status.custom_name || status.name,
              value: status.project_status_mapping_id,
              type: 'status' as const
            }))
          }))
        };
      } catch (error) {
        console.error(`Error processing project ${project.project_id}:`, error);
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

export const updatePhase = withAuth(async (user, { tenant }, phaseId: string, phaseData: Partial<IProjectPhase>): Promise<IProjectPhase | ProjectActionError> => {
    try {
        // Skip validation in development mode since we're handling the types correctly
        const { knex } = await createTenantKnex();
        const denied = await checkPermission(user, 'project', 'update', knex);
        if (denied) return denied;

        const updatedPhase = await withTransaction(knex, async (trx: Knex.Transaction) => {
            const projectId = await resolveProjectIdForPhase(trx, tenant, phaseId);
            if (!projectId) {
                throw new Error('Project phase not found');
            }
            await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, projectId, 'update');

            return await ProjectModel.updatePhase(trx, tenant, phaseId, {
                ...phaseData,
                start_date: phaseData.start_date ? new Date(phaseData.start_date) : null,
                end_date: phaseData.end_date ? new Date(phaseData.end_date) : null
            });
        });

        await publishEvent({
            eventType: 'PROJECT_PHASE_UPDATED',
            payload: {
                tenantId: tenant,
                projectId: updatedPhase.project_id,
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

export const markPhaseComplete = withAuth(async (
    user,
    { tenant },
    phaseId: string
): Promise<{
    phase: IProjectPhase;
    ready_entries: { entry_id: string; description: string }[];
}> => {
    const { knex } = await createTenantKnex();
    if (!await hasPermission(user, 'project', 'update', knex)) {
        throw new Error('Permission denied: Cannot update project');
    }

    const result = await withTransaction(knex, async (trx: Knex.Transaction) => {
        const projectId = await resolveProjectIdForPhase(trx, tenant, phaseId);
        if (!projectId) throw new Error('Project phase not found');
        await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, projectId, 'update');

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

        return {
            phase,
            projectId,
            ready_entries: readyRows.map((entry) => ({
                entry_id: entry.schedule_entry_id,
                description: entry.description,
            })),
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
});

export const reopenPhase = withAuth(async (
    user,
    { tenant },
    phaseId: string
): Promise<IProjectPhase> => {
    const { knex } = await createTenantKnex();
    if (!await hasPermission(user, 'project', 'update', knex)) {
        throw new Error('Permission denied: Cannot update project');
    }

    const result = await withTransaction(knex, async (trx: Knex.Transaction) => {
        const projectId = await resolveProjectIdForPhase(trx, tenant, phaseId);
        if (!projectId) throw new Error('Project phase not found');
        await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, projectId, 'update');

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
        return { phase, projectId };
    });

    revalidatePath(`/msp/projects/${result.projectId}`);
    return result.phase;
});

export const deletePhase = withAuth(async (user, { tenant }, phaseId: string): Promise<void | ProjectActionError> => {
    try {
        const { knex } = await createTenantKnex();
        const denied = await checkPermission(user, 'project', 'delete', knex);
        if (denied) return denied;

        let projectIdForEvent: string | null = null;
        await withTransaction(knex, async (trx: Knex.Transaction) => {
            const projectId = await resolveProjectIdForPhase(trx, tenant, phaseId);
            if (!projectId) {
                throw new Error('Project phase not found');
            }
            await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, projectId, 'update');
            projectIdForEvent = projectId;
            await ProjectModel.deletePhase(trx, tenant, phaseId);
        });

        if (projectIdForEvent) {
            await publishEvent({
                eventType: 'PROJECT_PHASE_DELETED',
                payload: {
                    tenantId: tenant,
                    projectId: projectIdForEvent,
                    phaseId,
                    userId: user.user_id,
                    timestamp: new Date().toISOString(),
                }
            });
        }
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
            await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, project.project_id, 'update');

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
        await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, phase.project_id, 'update');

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
            return loadAuthorizedProjectRow(trx, tenant, user as IUserWithRoles, projectId);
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

            await assertProjectCreateAllowed(trx, tenant, user as IUserWithRoles, {
                client_id: validatedData.client_id,
                assigned_to: validatedData.assigned_to,
            });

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
            return project;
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
    const project = await assertProjectMutationAllowed(trx, tenant, user, projectId, 'update', lockForUpdate);
    const decideRead = await createProjectReadDecider(trx, tenant, user);
    const decideUpdate = await createProjectActionDecider(trx, tenant, user, 'update');
    const [read, update] = await Promise.all([decideRead(project), decideUpdate(project)]);
    const fields = [...read.redactedFields, ...update.redactedFields];
    if (!read.allowed || !update.allowed || !projectReadProjection(project, fields)) {
        throw new Error('Permission denied: Cannot update project');
    }
    return { project, fields, decideRead, decideUpdate };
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
            const { fields } = await authorizeProjectEdit(trx, tenant, user, projectId);
            return { restrictedFields: projectRestrictedFields(Object.keys(updateProjectSchema.shape), fields) };
        });
    } catch (error) {
        const expected = projectActionErrorFrom(error);
        if (expected) return expected;
        throw error;
    }
});

export const updateProject = withAuth(async (user, { tenant }, projectId: string, projectData: Partial<IProject>): Promise<ProjectUpdateResult | ProjectActionError> => {
    try {
        // Remove tenant field if present in projectData
        const { tenant: tenantField, ...safeProjectData } = projectData;

        const { knex } = await createTenantKnex();

        const denied = await checkPermission(user, 'project', 'update', knex);
        if (denied) return denied;
        const readDenied = await checkPermission(user, 'project', 'read', knex);
        if (readDenied) return readDenied;

        const { beforeProject, updatedProject, billingCloseResult, activeStagingClaims, validatedData, responseFields } = await withTransaction(knex, async (trx: Knex.Transaction) => {
            const { project: beforeProject, fields, decideRead, decideUpdate } =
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
            const clientId = validatedData.client_id ?? beforeProject.client_id;
            const clientChanged = clientId !== beforeProject.client_id;
            if (clientChanged) {
                const destination = await getAuthorizedProjectPickerClients(trx, tenant, user, [clientId]);
                if (destination.length === 0) {
                    throw new Error('Permission denied: Cannot select this project client');
                }
            }
            const contactChanged = validatedData.contact_name_id !== undefined
                && validatedData.contact_name_id !== beforeProject.contact_name_id;
            const contactId = validatedData.contact_name_id === undefined
                ? beforeProject.contact_name_id
                : validatedData.contact_name_id;
            if ((clientChanged || contactChanged) && contactId) {
                // Serialize project edits and check the effective pair, including a contact hidden from the editor.
                const member = await tenantScopedTable(trx, 'contacts', tenant)
                    .where({ contact_name_id: contactId, client_id: clientId })
                    .forShare()
                    .first('contact_name_id');
                const canSelectContact = !contactChanged || (await loadQuickViewContacts(trx, tenant, user, clientId, [], [contactId])).length > 0;
                if (!member || !canSelectContact) {
                    if (projectRestrictedFields(['contact_name_id'], fields).length > 0) {
                        throw actionError(
                            'No project changes were saved. Ask someone who can edit the project contact to reassign the project.',
                            'projects:errors.project.contactReassignmentRestricted',
                        );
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

            const [updatedRead, updatedWrite] = await Promise.all([decideRead(project), decideUpdate(project)]);
            const responseFields = [...fields, ...updatedRead.redactedFields, ...updatedWrite.redactedFields];
            if (!updatedRead.allowed || !updatedWrite.allowed || !projectReadProjection(project, responseFields)) {
                throw new Error('Permission denied: Cannot update project');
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
            return { beforeProject, updatedProject: project, billingCloseResult, activeStagingClaims, validatedData, responseFields };
        });

        // If assigned_to was updated, fetch the full user details and publish event
        if ('assigned_to' in validatedData && beforeProject.assigned_to !== updatedProject.assigned_to) {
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
        if ('contact_name_id' in validatedData) {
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
        return projectReadProjection({
            ...updatedProject,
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

export const deleteProject = withAuth(async (
    user,
    { tenant },
    projectId: string
): Promise<(DeletionValidationResult & { success: boolean; deleted?: boolean }) | ActionPermissionError> => {
    try {
        const { knex } = await createTenantKnex();

        const denied = await checkPermission(user, 'project', 'delete', knex);
        if (denied) return denied;

        // Hide dependency details for projects the caller cannot read/delete.
        // Keep the callback check too so validation and deletion stay guarded inside the wrapper's transaction.
        await assertProjectMutationAllowed(knex, tenant, user as IUserWithRoles, projectId, 'delete');

        const result = await deleteEntityWithValidation('project', projectId, knex, tenant, async (trx, tenantId) => {
            await assertProjectMutationAllowed(trx as Knex.Transaction, tenantId, user as IUserWithRoles, projectId, 'delete');

            await deleteEntityTags(trx, projectId, 'project');

            const phaseIds = await tenantScopedTable(trx as Knex.Transaction, 'project_phases', tenantId)
                .where({ project_id: projectId })
                .pluck('phase_id');

            if (phaseIds.length > 0) {
                const taskIds = await tenantScopedTable(trx as Knex.Transaction, 'project_tasks', tenantId)
                    .whereIn('phase_id', phaseIds)
                    .pluck('task_id');

                if (taskIds.length > 0) {
                    await deleteEntitiesTags(trx, taskIds, 'project_task');
                }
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

            await ProjectModel.delete(trx, tenantId, projectId);
        });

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

        const projectRedactions = await withTransaction(knex, (trx: Knex.Transaction) =>
            assertProjectReadableWithRedactions(trx, tenant, user as IUserWithRoles, projectId)
        );

        // Fetch data that doesn't need to be in a transaction
        const [statuses, users] = await Promise.all([
            getProjectTaskStatusesInternal2(tenant, projectId, user),
            getAllUsers(),
        ]);

        // Fetch project-specific data within a transaction
        const { project, phases: rawPhases } = await withTransaction(knex, async (trx: Knex.Transaction) => {
            const [project, phases] = await Promise.all([
                loadAuthorizedProjectRow(trx, tenant, user as IUserWithRoles, projectId),
                ProjectModel.getPhases(trx, tenant, projectId),
            ]);
            return { project, phases };
        });
        if (!project) throw new Error('Permission denied by record authorization: Cannot read project');
        const phases = projectFamilyRows('phase', rawPhases, projectRedactions);

        // Fetch assigned user details if assigned_to exists
        let assignedUser: IUserWithRoles | null = null;
        if (project.assigned_to) {
            const foundUser = await findUserById(project.assigned_to);
            assignedUser = foundUser || null;
        }

        // Fetch contact details if needed
        let contact: { full_name: string } | undefined;
        if (project.contact_name_id && !isRecordFieldHidden('project', 'contact_name', projectRedactions)) {
            const contactData = await withTransaction(knex, async (trx: Knex.Transaction) => {
                return await tenantDb(trx, tenant).table('contacts')
                    .where({ contact_name_id: project.contact_name_id })
                    .select('full_name')
                    .first();
            });
            contact = contactData;
        }

        const detail = readableProjectDetail(project, contact, assignedUser, projectRedactions);
        return {
            ...detail,
            phases,
            statuses,
            users,
            clients: await loadProjectDetailClient(knex, tenant, user, detail.project),
        };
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
    knex: Knex, tenant: string, user: IUserWithRoles, project: IProject,
): Promise<ClientPickerOption[]> {
    const { client_id, client_name } = project;
    if (!client_id || !client_name) return [];
    const clients = await withTransaction(knex, (trx: Knex.Transaction) =>
        getAuthorizedProjectPickerClients(trx, tenant, user, [client_id]));
    return clients.map(({ client }) => client);
}

// Internal helper for getProjectTaskStatuses
async function getProjectTaskStatusesInternal2(
    tenant: string,
    projectId: string,
    user: IUser,
    phaseId?: string | null
): Promise<ProjectStatus[]> {
    const { knex } = await createTenantKnex();
    return await withTransaction(knex, async (trx: Knex.Transaction) => {
        return await getProjectTaskStatusesInternal(trx, tenant, projectId, user, phaseId);
    });
}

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
    clients: ClientPickerOption[];
}> => {
    try {
        const { knex } = await createTenantKnex();

        const denied = await checkPermission(user, 'project', 'read', knex);
        if (denied) return denied;

        const projectRedactions = await withTransaction(knex, (trx: Knex.Transaction) =>
            assertProjectReadableWithRedactions(trx, tenant, user as IUserWithRoles, projectId)
        );

        // Fetch data that doesn't need to be in a transaction
        const [statuses, users] = await Promise.all([
            getProjectTaskStatusesInternal2(tenant, projectId, user),
            getAllUsers(),
        ]);

        // Fetch project-specific data within a transaction
        const projectData = await withTransaction(knex, async (trx: Knex.Transaction) => {
            const [project, phases, rawTasks, checklistItemsMap, ticketLinksMap, taskResourcesMap] = await Promise.all([
                loadAuthorizedProjectRow(trx, tenant, user as IUserWithRoles, projectId),
                ProjectModel.getPhases(trx, tenant, projectId),
                ProjectTaskModel.getTasks(trx, tenant, projectId),
                ProjectTaskModel.getAllTaskChecklistItems(trx, tenant, projectId),
                ProjectTaskModel.getAllTaskTicketLinks(trx, tenant, projectId),
                ProjectTaskModel.getAllTaskResources(trx, tenant, projectId)
            ]);

            return { project, phases, rawTasks, checklistItemsMap, ticketLinksMap, taskResourcesMap };
        });

        const { project, phases: rawPhases, rawTasks, checklistItemsMap, ticketLinksMap, taskResourcesMap } = projectData;
        if (!project) throw new Error('Permission denied by record authorization: Cannot read project');
        const phases = projectFamilyRows('phase', rawPhases, projectRedactions);

        // Fetch assigned user details if assigned_to exists
        if (project.assigned_to) {
            const assignedUser = await findUserById(project.assigned_to);
            project.assigned_user = assignedUser || null;
        }

        const tasks = projectFamilyRows('task', rawTasks.map((task): IProjectTask & {
            checklist_items: ITaskChecklistItem[],
            resources: any[]
        } => ({
            ...task,
            checklist_items: checklistItemsMap[task.task_id] || [],
            resources: taskResourcesMap[task.task_id] || []
        })), projectRedactions);

        const ticketLinks = Object.values(ticketLinksMap).flat();
        const allowedTicketIds = await withTransaction(knex, async (trx: Knex.Transaction) =>
            filterAuthorizedTicketIds(
                trx,
                tenant,
                user as IUserWithRoles,
                ticketLinks.map((link) => link.ticket_id)
            )
        );
        const authorizedTicketLinks = ticketLinks.map((link) => applyTicketLinkRestriction(link, allowedTicketIds));

        const contact = project.contact_name && !isRecordFieldHidden('project', 'contact_name', projectRedactions) ? {
            full_name: project.contact_name
        } : undefined;

        const detail = readableProjectDetail(project, contact, project.assigned_user || null, projectRedactions);
        return {
            ...detail,
            phases,
            tasks,
            ticketLinks: authorizedTicketLinks,
            statuses,
            users,
            clients: await loadProjectDetailClient(knex, tenant, user, detail.project),
        };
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
            await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, projectId, 'update');
            await ProjectModel.updateStructure(trx, tenant, projectId, updates);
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
            await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, projectId, 'update');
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
            await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, projectId, 'update');

            const relatedProjectIds = await resolveProjectIdsForStatus(trx, tenant, statusId);
            if (relatedProjectIds.length > 0) {
                await Promise.all(
                    relatedProjectIds.map((relatedProjectId) =>
                        assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, relatedProjectId, 'update')
                    )
                );
            }

            return await ProjectModel.updateProjectStatus(trx, tenant, statusId, statusData, mappingData);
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

export const deleteProjectStatus = withAuth(async (user, { tenant }, statusId: string): Promise<void | ProjectActionError> => {
    try {
        const { knex } = await createTenantKnex();
        const denied = await checkPermission(user, 'project', 'delete', knex);
        if (denied) return denied;

        await withTransaction(knex, async (trx: Knex.Transaction) => {
            const projectIds = await resolveProjectIdsForStatus(trx, tenant, statusId);
            if (projectIds.length > 0) {
                await Promise.all(
                    projectIds.map((projectId) =>
                        assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, projectId, 'update')
                    )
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
