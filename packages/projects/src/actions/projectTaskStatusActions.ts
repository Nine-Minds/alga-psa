'use server';

import { Knex } from 'knex';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import type { DeletionValidationResult, IProjectStatusMapping, IStatus } from '@alga-psa/types';
import type { IUserWithRoles } from '@alga-psa/types';
import ProjectModel, { statusMappingSemanticKey } from '@alga-psa/projects/models/project';
import {
  BuiltinAuthorizationKernelProvider,
  BundleAuthorizationKernelProvider,
  RequestLocalAuthorizationCache,
  createAuthorizationKernel,
  type AuthorizationRecord,
  type AuthorizationSubject,
} from '@alga-psa/authorization/kernel';
import { resolveBundleNarrowingRulesForEvaluation } from '@alga-psa/authorization/bundles/service';
import { createProjectReadAuthorizer } from '../lib/projectReadAuthorization';
import { assertProjectChildFieldsWritable, isProjectChildFieldRedacted, isProjectFieldRedacted, isWholeProjectRedacted } from '../lib/projectReadProjection';
import {
  actionError,
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';

import { getScopedProjectStatusMappings, ProjectStatusMappingDetails } from '../lib/projectStatusMappingUtils';
import { validateData } from '@alga-psa/validation';
import { updateProjectStatusMappingSchema } from '../schemas/project.schemas';
import {
  bucketProjectStatusRenameImpact,
  type ProjectStatusRenameImpact,
  type ProjectStatusRenameImpactRow,
} from '../lib/projectStatusRenameImpact';

export type ProjectTaskStatusActionError = ActionMessageError | ActionPermissionError;

const EXPECTED_PROJECT_TASK_STATUS_ERROR_PREFIXES = [
  'Cannot delete the last status in a project',
  'Cannot delete status with',
  'Cannot delete status',
  'Cannot reorder project task statuses',
  'Cannot remove phase statuses without project default statuses',
  'Phase task status removal could not resolve a replacement status mapping',
  'Project not found',
  'Project phase not found',
  'Project task status not found',
  'Status mapping not found',
  'Unable to resolve replacement status mapping for phase task',
];

function projectTaskStatusActionErrorFrom(error: unknown): ProjectTaskStatusActionError | null {
  if (error instanceof Error) {
    if (error.message.includes('Permission denied')) {
      return permissionError(error.message);
    }
    if (EXPECTED_PROJECT_TASK_STATUS_ERROR_PREFIXES.some((message) => error.message.startsWith(message))) {
      return actionError(error.message);
    }
  }

  const dbError = error as { code?: string; column?: string };
  if (dbError?.code === '22P02') {
    return actionError('One of the selected status values is invalid. Please refresh and try again.', 'projects:errors.status.invalidValue');
  }
  if (dbError?.code === '23502') {
    return dbError.column
      ? actionError(
          `Missing required status field: ${dbError.column}.`,
          'projects:errors.status.missingFieldNamed',
          { field: dbError.column },
        )
      : actionError('Missing required status field.', 'projects:errors.status.missingField');
  }
  if (dbError?.code === '23503') {
    return actionError('One of the selected project statuses no longer exists. Please refresh and try again.', 'projects:errors.status.referenceMissing');
  }
  if (dbError?.code === '23505') {
    return actionError('A project task status with these settings already exists.', 'projects:errors.status.duplicate');
  }
  if (dbError?.code === '23514') {
    return actionError('One of the status values is not allowed. Please review the form and try again.', 'projects:errors.status.notAllowed');
  }

  return null;
}

type ProjectStatusUsage = {
  count: number;
  projectNames: string[];
};

// LEVERAGE: pattern tenant-scoped-table -- this generic wrapper over tenantDb().table()
// is now hand-written in at least five modules (packages/db/src/models/userPreferences.ts,
// packages/db/src/lib/reassignTicketResources.ts, packages/documents, packages/projects x2).
// It belongs in @alga-psa/db next to tenantDb.
function tenantScopedTable<Row extends {} = any>(
  conn: Knex | Knex.Transaction,
  table: string,
  tenant: string,
): Knex.QueryBuilder<Row, Row[]> {
  return tenantDb(conn, tenant).table<Row>(table);
}

/** Serialize library creation and reordering with the same tenant/type lock. */
async function lockProjectTaskStatusLibrary(trx: Knex.Transaction, tenant: string): Promise<void> {
  const key = `${tenant}:project_task:project_task`;
  let hash = 0;
  for (let index = 0; index < key.length; index++) hash = ((hash << 5) - hash + key.charCodeAt(index)) | 0;
  await trx.raw('SELECT pg_advisory_xact_lock(?)', [Math.abs(hash) % 2147483647]);
}

function formatProjectUsageDescription(projectNames: string[], count: number): string {
  const visibleNames = projectNames.slice(0, 5);
  const remainingCount = count - visibleNames.length;
  const suffix = remainingCount > 0 ? ` and ${remainingCount} more` : '';

  return `Projects: ${visibleNames.join(', ')}${suffix}`;
}

async function getTenantProjectStatusUsage(
  trx: Knex.Transaction,
  tenant: string,
  statusId: string
): Promise<ProjectStatusUsage> {
  const usageQuery = tenantScopedTable(trx, 'project_status_mappings as psm', tenant);
  tenantDb(trx, tenant).tenantJoin(usageQuery, 'projects as p', 'psm.project_id', 'p.project_id', { type: 'left' });
  const rows = await usageQuery
    .where({ 'psm.status_id': statusId })
    .distinct<{ project_id: string; project_name: string | null }[]>(
      'psm.project_id as project_id',
      'p.project_name as project_name'
    )
    .orderBy('p.project_name');

  return {
    count: rows.length,
    projectNames: rows.map((row) => row.project_name || `Unknown project (${row.project_id})`)
  };
}

type ProjectTemplateStatusUsage = {
  count: number;
  templateNames: string[];
};

async function getTenantProjectTemplateStatusUsage(
  trx: Knex.Transaction,
  tenant: string,
  statusId: string
): Promise<ProjectTemplateStatusUsage> {
  const usageQuery = tenantScopedTable(trx, 'project_template_status_mappings as ptsm', tenant);
  tenantDb(trx, tenant).tenantJoin(usageQuery, 'project_templates as t', 'ptsm.template_id', 't.template_id', { type: 'left' });
  const rows = await usageQuery
    .where({ 'ptsm.status_id': statusId })
    .distinct<{ template_id: string; template_name: string | null }[]>(
      'ptsm.template_id as template_id',
      't.template_name as template_name'
    )
    .orderBy('t.template_name');

  return {
    count: rows.length,
    templateNames: rows.map((row) => row.template_name || `Unknown template (${row.template_id})`)
  };
}

function formatTemplateUsageDescription(templateNames: string[], count: number): string {
  const visibleNames = templateNames.slice(0, 5);
  const remainingCount = count - visibleNames.length;
  const suffix = remainingCount > 0 ? ` and ${remainingCount} more` : '';

  return `Templates: ${visibleNames.join(', ')}${suffix}`;
}

export async function buildTenantProjectStatusDeletionValidation(
  trx: Knex.Transaction,
  tenant: string,
  statusId: string
): Promise<DeletionValidationResult> {
  const status = await tenantScopedTable(trx, 'statuses', tenant)
    .where({ status_id: statusId, status_type: 'project_task' })
    .first<{ status_id: string; name: string }>('status_id', 'name');

  if (!status) {
    return {
      canDelete: false,
      code: 'NOT_FOUND',
      message: 'Project task status not found.',
      dependencies: [],
      alternatives: []
    };
  }

  const templateUsage = await getTenantProjectTemplateStatusUsage(trx, tenant, statusId);
  if (templateUsage.count > 0) {
    const templateLabel = templateUsage.count === 1 ? 'project template' : 'project templates';

    return {
      canDelete: false,
      code: 'DEPENDENCIES_EXIST',
      message: `Cannot delete status "${status.name}" because it is used by ${templateUsage.count} ${templateLabel}. Replace the status in each template's Status Columns before deleting.`,
      dependencies: [{
        type: 'project_template',
        count: templateUsage.count,
        label: templateLabel,
        description: formatTemplateUsageDescription(templateUsage.templateNames, templateUsage.count)
      }],
      alternatives: []
    };
  }

  const usage = await getTenantProjectStatusUsage(trx, tenant, statusId);
  if (usage.count > 0) {
    const projectLabel = usage.count === 1 ? 'project' : 'projects';

    return {
      canDelete: false,
      code: 'DEPENDENCIES_EXIST',
      message: `Cannot delete status "${status.name}" because it is used by ${usage.count} ${projectLabel}.`,
      dependencies: [{
        type: 'project',
        count: usage.count,
        label: projectLabel,
        description: formatProjectUsageDescription(usage.projectNames, usage.count)
      }],
      alternatives: []
    };
  }

  return {
    canDelete: true,
    dependencies: [],
    alternatives: []
  };
}

function extractRoleIdsFromUser(user: IUserWithRoles): string[] {
  if (!Array.isArray(user.roles)) {
    return [];
  }

  return user.roles
    .map((role) => {
      if (typeof role === 'string') {
        return role;
      }
      return typeof role?.role_id === 'string' ? role.role_id : null;
    })
    .filter((value): value is string => Boolean(value));
}

async function resolveAuthorizationSubjectForUser(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles
): Promise<AuthorizationSubject> {
  let roleIds = extractRoleIdsFromUser(user);
  if (roleIds.length === 0) {
    try {
      const roleRows = await tenantScopedTable(trx, 'user_roles', tenant)
        .where({ user_id: user.user_id })
        .select<{ role_id: string }[]>('role_id');
      roleIds = roleRows.map((row) => row.role_id);
    } catch {
      roleIds = [];
    }
  }

  const [teamRows, managedRows] = await Promise.all([
    tenantScopedTable(trx, 'team_members', tenant).where({ user_id: user.user_id }).select<{ team_id: string }[]>('team_id').catch(() => []),
    tenantScopedTable(trx, 'users', tenant).where({ reports_to: user.user_id }).select<{ user_id: string }[]>('user_id').catch(() => []),
  ]);

  return {
    tenant,
    userId: user.user_id,
    userType: user.user_type,
    roleIds,
    teamIds: teamRows.map((row) => row.team_id),
    managedUserIds: managedRows.map((row) => row.user_id),
    clientId: user.clientId ?? null,
    portfolioClientIds: user.clientId ? [user.clientId] : [],
  };
}

function toProjectAuthorizationRecord(project: {
  project_id?: string | null;
  client_id?: string | null;
  assigned_to?: string | null;
}): AuthorizationRecord {
  const assignedUserIds =
    typeof project.assigned_to === 'string' && project.assigned_to.length > 0 ? [project.assigned_to] : [];

  return {
    id: project.project_id ?? null,
    ownerUserId: project.assigned_to ?? null,
    assignedUserIds,
    clientId: project.client_id ?? null,
  };
}

async function assertProjectReadAllowed(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  projectId: string
): Promise<void> {
  const project = await ProjectModel.getById(trx, tenant, projectId);
  if (!project) {
    throw new Error('Project not found');
  }

  const subject = await resolveAuthorizationSubjectForUser(trx, tenant, user);
  const authorizationKernel = createAuthorizationKernel({
    builtinProvider: new BuiltinAuthorizationKernelProvider(),
    bundleProvider: new BundleAuthorizationKernelProvider({
      resolveRules: async (input) => {
        try {
          return await resolveBundleNarrowingRulesForEvaluation(trx, input);
        } catch {
          return [];
        }
      },
    }),
    rbacEvaluator: async () => true,
  });
  const requestCache = new RequestLocalAuthorizationCache();

  const decision = await authorizationKernel.authorizeResource({
    subject,
    resource: { type: 'project', action: 'read', id: projectId },
    record: toProjectAuthorizationRecord(project),
    requestCache,
    knex: trx,
  });

  if (!decision.allowed || decision.redactedFields.length > 0) {
    throw new Error('Permission denied: Cannot read project');
  }
}

async function assertProjectMutationAllowed(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  projectId: string,
  writes: readonly { resource: string; fields: readonly string[] }[],
): Promise<void> {
  await assertProjectReadAllowed(trx, tenant, user, projectId);
  const project = await ProjectModel.getById(trx, tenant, projectId);
  if (!project) throw new Error('Project not found');
  const authorizeUpdate = await createProjectReadAuthorizer(trx, tenant, user, 'update');
  const decision = await authorizeUpdate(project);
  if (!decision.allowed || isWholeProjectRedacted(decision.redactedFields ?? [])) {
    throw new Error('Permission denied: Cannot update project');
  }
  for (const write of writes) {
    assertProjectChildFieldsWritable(decision.redactedFields ?? [], write.resource, write.fields);
  }
}

function resolveReplacementStatusMapping(
  sourceMapping: ProjectStatusMappingDetails,
  targetMappings: ProjectStatusMappingDetails[]
): ProjectStatusMappingDetails | null {
  const sourceKey = statusMappingSemanticKey(sourceMapping);
  if (sourceKey) {
    const matches = targetMappings.filter(mapping => statusMappingSemanticKey(mapping) === sourceKey);
    const original = matches.find(mapping => mapping.display_order === sourceMapping.display_order && mapping.custom_name === sourceMapping.custom_name)
      ?? matches.find(mapping => mapping.display_order === sourceMapping.display_order)
      ?? matches.find(mapping => mapping.custom_name === sourceMapping.custom_name)
      ?? matches[0];
    if (original) return original;
  }
  // A phase-only status has no corresponding default; retain the established
  // name/closed-state fallback for that case.
  const sourceName = sourceMapping.name ?? sourceMapping.status_name ?? null;

  if (sourceName) {
    const sameNameTarget = targetMappings.find((mapping) => {
      const targetName = mapping.name ?? mapping.status_name ?? null;
      return targetName === sourceName;
    });

    if (sameNameTarget) {
      return sameNameTarget;
    }
  }

  const sameClosedStateTarget = targetMappings.find(
    (mapping) => Boolean(mapping.is_closed) === Boolean(sourceMapping.is_closed)
  );

  return sameClosedStateTarget ?? targetMappings[0] ?? null;
}

/**
 * Add a status to a project
 */
export const addStatusToProject = withAuth(async (
  user,
  { tenant },
  projectId: string,
  statusData: {
    status_id?: string;  // From tenant library
    standard_status_id?: string;  // Standard status
    custom_name?: string;  // Override name
    is_visible?: boolean;
  },
  phaseId?: string | null
): Promise<IProjectStatusMapping | ProjectTaskStatusActionError> => {
  try {
    // RBAC check
    if (!await hasPermission(user, 'project', 'update')) {
      throw new Error('Permission denied: Cannot update project');
    }

    const { knex } = await createTenantKnex();

    return await withTransaction(knex, async (trx) => {
      const writes = [
        { resource: 'project_status_mappings', fields: ['project_status_mapping_id', 'tenant', 'project_id', 'phase_id', 'status_id', 'standard_status_id', 'is_standard', 'custom_name', 'display_order', 'is_visible', 'created_at', 'updated_at'] },
        ...(phaseId ? [{ resource: 'project_tasks', fields: ['project_status_mapping_id'] }] : []),
      ];
      await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, projectId, writes);
      if (phaseId) {
        const phase = await tenantScopedTable(trx, 'project_phases', tenant).where({ phase_id: phaseId }).first();
        if (!phase || phase.project_id !== projectId) throw new Error('Project phase not found');
      }

      // When adding the first phase-scoped mapping, the phase is about to move
      // from "defaults" (phase_id IS NULL) to "custom" (phase-scoped) scope.
      // Establish the complete effective set by cloning the project defaults
      // into the phase and remapping existing tasks, so no task is silently
      // dropped from the phase's columns. If the phase already has scoped
      // mappings (or the project has no defaults) this is a no-op.
      if (phaseId) {
        await ProjectModel.copyProjectStatusMappingsToPhase(trx, tenant, projectId, phaseId);
      }

      // Get next display_order
      const maxOrderQuery = tenantScopedTable(trx, 'project_status_mappings', tenant)
        .where({ project_id: projectId });

    if (phaseId) {
      maxOrderQuery.andWhere('phase_id', phaseId);
    } else {
      maxOrderQuery.whereNull('phase_id');
    }

    const maxOrder = await maxOrderQuery
      .max('display_order as max')
      .first();

    const displayOrder = (maxOrder?.max ?? 0) + 1;

    const [mapping] = await tenantScopedTable(trx, 'project_status_mappings', tenant)
      .insert({
        tenant,
        project_id: projectId,
        phase_id: phaseId ?? null,
        status_id: statusData.status_id,
        standard_status_id: statusData.standard_status_id,
        is_standard: !!statusData.standard_status_id,
        custom_name: statusData.custom_name,
        display_order: displayOrder,
        is_visible: statusData.is_visible ?? true
      })
      .returning('*');

      return mapping;
    });
  } catch (error) {
    const expected = projectTaskStatusActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

/**
 * Get all status mappings for a project
 */
export const getProjectStatusMappings = withAuth(async (
  user,
  { tenant },
  projectId: string,
  phaseId?: string | null
): Promise<IProjectStatusMapping[]> => {
  const { knex } = await createTenantKnex();

  return await withTransaction(knex, async (trx) => {
    if (!await hasPermission(user, 'project', 'read', trx)) {
      throw new Error('Permission denied: Cannot read project');
    }
    await assertProjectReadAllowed(trx, tenant, user as IUserWithRoles, projectId);
    return await getScopedProjectStatusMappings(trx, tenant, projectId, phaseId);
  });
});

/**
 * How many phase-scoped status columns each phase of a project owns, resolved
 * in one query. A phase with zero rows is inheriting the project defaults; any
 * other count means it has forked. Boards and phase lists use this to show
 * which phases are forked instead of making the user open every Configure
 * dialog one by one.
 */
export const getPhaseCustomStatusCounts = withAuth(async (
  user,
  { tenant },
  projectId: string
): Promise<Record<string, number> | ProjectTaskStatusActionError> => {
  try {
    const { knex } = await createTenantKnex();

    return await withTransaction(knex, async (trx) => {
      if (!await hasPermission(user, 'project', 'read', trx)) {
        throw new Error('Permission denied: Cannot read project');
      }
      await assertProjectReadAllowed(trx, tenant, user as IUserWithRoles, projectId);

      const rows = (await tenantScopedTable(trx, 'project_status_mappings', tenant)
        .where({ project_id: projectId })
        .whereNotNull('phase_id')
        .groupBy('phase_id')
        .select('phase_id')
        .count('* as count')) as unknown as Array<{ phase_id: string; count: string | number }>;

      const counts: Record<string, number> = {};
      for (const row of rows) {
        counts[row.phase_id] = Number(row.count) || 0;
      }
      return counts;
    });
  } catch (error) {
    const expected = projectTaskStatusActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

/**
 * Read-only: where a rename of one library status actually lands. The match set
 * is every column linked to the status plus every column that renders the same
 * label today; `bucketProjectStatusRenameImpact` splits it into the columns
 * that follow the rename and the ones that silently keep the old name, so the
 * Edit Status dialog can name the projects that will diverge before the rename
 * is committed. No data is changed.
 */
export const getProjectStatusRenameImpact = withAuth(async (
  user,
  { tenant },
  statusId: string
): Promise<ProjectStatusRenameImpact | ProjectTaskStatusActionError> => {
  try {
    const { knex } = await createTenantKnex();

    return await withTransaction(knex, async (trx) => {
      if (!await hasPermission(user, 'project', 'read', trx)) {
        throw new Error('Permission denied: Cannot read project');
      }

      const status = await tenantScopedTable(trx, 'statuses', tenant)
        .where({ status_id: statusId })
        .first<IStatus | undefined>();

      if (!status) {
        throw new Error('Project task status not found');
      }

      const query = tenantScopedTable(trx, 'project_status_mappings as psm', tenant);
      const scoped = tenantDb(trx, tenant);
      scoped.tenantJoin(query, 'projects as p', 'psm.project_id', 'p.project_id', { type: 'left' });
      scoped.tenantJoin(query, 'statuses as s', 'psm.status_id', 's.status_id', { type: 'left' });
      scoped.tenantJoin(query, 'standard_statuses as ss', 'psm.standard_status_id', 'ss.standard_status_id', { type: 'left' });

      const rows = await query
        .where((builder) => {
          builder
            .where('psm.status_id', statusId)
            .orWhereRaw('lower(trim(COALESCE(psm.custom_name, s.name, ss.name))) = ?', [
              status.name.trim().toLowerCase(),
            ]);
        })
        .select<ProjectStatusRenameImpactRow[]>(
          'psm.status_id as status_id',
          'psm.custom_name as custom_name',
          'psm.project_id as project_id',
          'p.project_name as project_name'
        );

      const authorizeProjectRead = await createProjectReadAuthorizer(trx, tenant, user as IUserWithRoles);
      const visibleRows: ProjectStatusRenameImpactRow[] = [];
      const decisions = new Map<string, Awaited<ReturnType<typeof authorizeProjectRead>>>();
      for (const row of rows) {
        let decision = decisions.get(row.project_id);
        if (!decision) {
          const project = await ProjectModel.getById(trx, tenant, row.project_id);
          decision = project ? await authorizeProjectRead(project) : { allowed: false, redactedFields: [] };
          decisions.set(row.project_id, decision);
        }
        if (!decision.allowed || isWholeProjectRedacted(decision.redactedFields ?? [])
          || isProjectFieldRedacted(decision.redactedFields ?? [], 'project_name')
          || isProjectChildFieldRedacted(decision.redactedFields ?? [], 'project_status_mappings', 'custom_name')
          || isProjectChildFieldRedacted(decision.redactedFields ?? [], 'statuses', 'name')
          || isProjectChildFieldRedacted(decision.redactedFields ?? [], 'standard_statuses', 'name')) {
          continue;
        }
        visibleRows.push(row);
      }

      return bucketProjectStatusRenameImpact(visibleRows, statusId, status.name);
    });
  } catch (error) {
    const expected = projectTaskStatusActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

/**
 * Copy project default statuses into a phase as custom mappings.
 */
export const copyProjectStatusesToPhase = withAuth(async (
  user,
  { tenant },
  projectId: string,
  phaseId: string
): Promise<IProjectStatusMapping[] | ProjectTaskStatusActionError> => {
  try {
    if (!await hasPermission(user, 'project', 'update')) {
      throw new Error('Permission denied: Cannot update project');
    }

    const { knex } = await createTenantKnex();

    return await withTransaction(knex, async (trx) => {
      await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, projectId, [
        { resource: 'project_status_mappings', fields: ['project_status_mapping_id', 'tenant', 'project_id', 'phase_id', 'status_id', 'standard_status_id', 'is_standard', 'custom_name', 'display_order', 'is_visible', 'created_at', 'updated_at'] },
        { resource: 'project_tasks', fields: ['project_status_mapping_id'] },
      ]);
      const phase = await tenantScopedTable(trx, 'project_phases', tenant).where({ phase_id: phaseId }).first();
      if (!phase || phase.project_id !== projectId) throw new Error('Project phase not found');

      // Clone project defaults into the phase and remap existing phase tasks by
      // stable semantic identity (never nullable status_id alone, which
      // collapsed every standard mapping onto the first clone).
      return await ProjectModel.copyProjectStatusMappingsToPhase(trx, tenant, projectId, phaseId);
    });
  } catch (error) {
    const expected = projectTaskStatusActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

/**
 * Remove all custom statuses for a phase and revert it to project defaults.
 */
export const removePhaseStatuses = withAuth(async (
  user,
  { tenant },
  phaseId: string
): Promise<void | ProjectTaskStatusActionError> => {
  try {
    if (!await hasPermission(user, 'project', 'update')) {
      throw new Error('Permission denied: Cannot update project');
    }

    const { knex } = await createTenantKnex();

    return await withTransaction(knex, async (trx) => {
      const phase = await tenantScopedTable(trx, 'project_phases', tenant)
      .where({ phase_id: phaseId })
      .first();

    if (!phase) {
      throw new Error('Project phase not found');
    }
    await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, phase.project_id, [
      { resource: 'project_status_mappings', fields: ['project_status_mapping_id', 'tenant', 'project_id', 'phase_id', 'status_id', 'standard_status_id', 'is_standard', 'custom_name', 'display_order', 'is_visible', 'created_at', 'updated_at'] },
      { resource: 'project_tasks', fields: ['project_status_mapping_id'] },
    ]);

    const phaseMappings = await getScopedProjectStatusMappings(trx, tenant, phase.project_id, phaseId);
    if (phaseMappings.length === 0) {
      return;
    }

    const defaultMappings = await getScopedProjectStatusMappings(trx, tenant, phase.project_id);
    if (defaultMappings.length === 0) {
      throw new Error('Cannot remove phase statuses without project default statuses');
    }

    // Group phase mappings by their replacement target to batch updates
    const updatesByReplacement = new Map<string, string[]>();
    for (const phaseMapping of phaseMappings) {
      const replacementMapping = resolveReplacementStatusMapping(phaseMapping, defaultMappings);

      if (!replacementMapping) {
        throw new Error('Phase task status removal could not resolve a replacement status mapping.');
      }

      const existing = updatesByReplacement.get(replacementMapping.project_status_mapping_id) || [];
      existing.push(phaseMapping.project_status_mapping_id);
      updatesByReplacement.set(replacementMapping.project_status_mapping_id, existing);
    }

    // Batch update: one UPDATE per replacement target
    for (const [replacementId, oldIds] of updatesByReplacement) {
      await tenantScopedTable(trx, 'project_tasks', tenant)
        .where({ phase_id: phaseId })
        .whereIn('project_status_mapping_id', oldIds)
        .update({ project_status_mapping_id: replacementId });
    }

      await tenantScopedTable(trx, 'project_status_mappings', tenant)
        .where({ phase_id: phaseId })
        .del();
    });
  } catch (error) {
    const expected = projectTaskStatusActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

/**
 * Update a project status mapping
 */
export const updateProjectStatusMapping = withAuth(async (
  user,
  { tenant },
  mappingId: string,
  updates: {
    custom_name?: string;
    display_order?: number;
    is_visible?: boolean;
  }
): Promise<void | ProjectTaskStatusActionError> => {
  try {
    const validatedUpdates = validateData(updateProjectStatusMappingSchema, updates);
    // RBAC check
    if (!await hasPermission(user, 'project', 'update')) {
      throw new Error('Permission denied: Cannot update project');
    }

    const { knex } = await createTenantKnex();

    await withTransaction(knex, async (trx) => {
      const existingMapping = await tenantScopedTable(trx, 'project_status_mappings', tenant)
      .where({ project_status_mapping_id: mappingId })
      .first();

    if (!existingMapping) {
      throw new Error('Status mapping not found');
    }

    await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, existingMapping.project_id, [
      { resource: 'project_status_mappings', fields: Object.keys(validatedUpdates) },
    ]);

      await tenantScopedTable(trx, 'project_status_mappings', tenant)
        .where({ project_status_mapping_id: mappingId })
        .update(validatedUpdates);
    });
  } catch (error) {
    const expected = projectTaskStatusActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

/**
 * Get the number of tasks assigned to a status mapping.
 */
export const getStatusMappingTaskCount = withAuth(async (
  user,
  { tenant },
  mappingId: string
): Promise<number | ProjectTaskStatusActionError> => {
  try {
    const { knex } = await createTenantKnex();
    if (!await hasPermission(user, 'project', 'read', knex)) {
      throw new Error('Permission denied: Cannot read project');
    }

    await withTransaction(knex, async (trx) => {
      const mapping = await tenantScopedTable(trx, 'project_status_mappings', tenant)
        .where({ project_status_mapping_id: mappingId })
        .first();

      if (!mapping) {
        throw new Error('Status mapping not found');
      }
      await assertProjectReadAllowed(trx, tenant, user as IUserWithRoles, mapping.project_id);
    });

    const result = await tenantScopedTable(knex, 'project_tasks', tenant)
      .where({ project_status_mapping_id: mappingId })
      .count('* as count')
      .first();
    return parseInt(result?.count as string) || 0;
  } catch (error) {
    const expected = projectTaskStatusActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

/**
 * Delete a project status mapping, optionally moving tasks to another status first.
 */
export const deleteProjectStatusMapping = withAuth(async (
  user,
  { tenant },
  mappingId: string,
  moveTasksToMappingId?: string
): Promise<void | ProjectTaskStatusActionError> => {
  try {
    if (!await hasPermission(user, 'project', 'update')) {
      throw new Error('Permission denied: Cannot update project');
    }

    const { knex } = await createTenantKnex();

    return await withTransaction(knex, async (trx) => {
      const mapping = await tenantScopedTable(trx, 'project_status_mappings', tenant)
      .where({ project_status_mapping_id: mappingId })
      .first();

    if (!mapping) {
      throw new Error('Status mapping not found');
    }
    await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, mapping.project_id, [
      { resource: 'project_status_mappings', fields: ['project_status_mapping_id', 'tenant', 'project_id', 'phase_id', 'status_id', 'standard_status_id', 'is_standard', 'custom_name', 'display_order', 'is_visible', 'created_at', 'updated_at'] },
      ...(moveTasksToMappingId ? [{ resource: 'project_tasks', fields: ['project_status_mapping_id'] }] : []),
    ]);

    // Move tasks if a target mapping is provided
    if (moveTasksToMappingId) {
      const replacement = await tenantScopedTable(trx, 'project_status_mappings', tenant)
        .where({ project_status_mapping_id: moveTasksToMappingId }).first();
      if (!replacement || replacement.project_id !== mapping.project_id ||
          (replacement.phase_id ?? null) !== (mapping.phase_id ?? null)) {
        throw new Error('Project task status not found in the same project and phase scope');
      }
      if (moveTasksToMappingId === mappingId) throw new Error('Cannot delete status by moving tasks to itself');
      await tenantScopedTable(trx, 'project_tasks', tenant)
        .where({ project_status_mapping_id: mappingId })
        .update({ project_status_mapping_id: moveTasksToMappingId });
    } else {
      // Check for orphaned tasks
      const taskCount = await tenantScopedTable(trx, 'project_tasks', tenant)
        .where({ project_status_mapping_id: mappingId })
        .count('* as count')
        .first();

      if (parseInt(taskCount?.count as string) > 0) {
        throw new Error(
          `Cannot delete status with ${taskCount?.count} assigned tasks. ` +
          `Please move tasks to another status first.`
        );
      }
    }

    // Validate: Must have at least 1 status remaining in the same scope
    const remainingQuery = tenantScopedTable(trx, 'project_status_mappings', tenant)
      .where({ project_id: mapping.project_id })
      .whereNot({ project_status_mapping_id: mappingId });

    if (mapping.phase_id) {
      remainingQuery.where({ phase_id: mapping.phase_id });
    } else {
      remainingQuery.whereNull('phase_id');
    }

    const remainingCount = await remainingQuery.count('* as count').first();

    if (parseInt(remainingCount?.count as string) < 1) {
      throw new Error('Cannot delete the last status in a project');
    }

      await tenantScopedTable(trx, 'project_status_mappings', tenant)
        .where({ project_status_mapping_id: mappingId })
        .del();
    });
  } catch (error) {
    const expected = projectTaskStatusActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

/**
 * Reorder project statuses
 */
export const reorderProjectStatuses = withAuth(async (
  user,
  { tenant },
  projectId: string,
  statusOrder: Array<{ mapping_id: string; display_order: number }>,
  phaseId?: string | null
): Promise<void | ProjectTaskStatusActionError> => {
  try {
    // RBAC check
    if (!await hasPermission(user, 'project', 'update')) {
      throw new Error('Permission denied: Cannot update project');
    }

    const { knex } = await createTenantKnex();

    return await withTransaction(knex, async (trx) => {
      await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, projectId, [
        { resource: 'project_status_mappings', fields: ['display_order'] },
      ]);

    for (const { mapping_id, display_order } of statusOrder) {
      const query = tenantScopedTable(trx, 'project_status_mappings', tenant)
        .where({
          project_status_mapping_id: mapping_id,
          project_id: projectId
        });

      if (phaseId) {
        query.andWhere('phase_id', phaseId);
      } else {
        query.whereNull('phase_id');
      }

      await query.update({ display_order });
    }
    });
  } catch (error) {
    const expected = projectTaskStatusActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

/**
 * Get tenant's project task status library
 * Returns statuses from the 'statuses' table (new system) if available,
 * otherwise falls back to 'standard_statuses' table (old system)
 */
export const getTenantProjectStatuses = withAuth(async (
  user,
  { tenant }
): Promise<IStatus[] | ProjectTaskStatusActionError> => {
  try {
    const { knex } = await createTenantKnex();

    if (!await hasPermission(user, 'project', 'read', knex)) {
      throw new Error('Permission denied: Cannot read project');
    }

    // First try the new statuses table
    const regularStatuses = await tenantScopedTable(knex, 'statuses', tenant)
      .where({ status_type: 'project_task' })
      .orderBy('order_number');

    console.log(`[getTenantProjectStatuses] Found ${regularStatuses.length} statuses in 'statuses' table for tenant ${tenant}`);

    if (regularStatuses.length > 0) {
      return regularStatuses;
    }

    // Fall back to standard_statuses table (old system)
    const standardStatuses = await tenantDb(knex, tenant).table('standard_statuses')
      .where({ item_type: 'project_task' })
      .orderBy('display_order');

    console.log(`[getTenantProjectStatuses] Found ${standardStatuses.length} statuses in 'standard_statuses' table for tenant ${tenant}`);

    // Map standard_statuses to IStatus format for compatibility
    return standardStatuses.map((s: any) => ({
      status_id: s.standard_status_id,
      tenant,
      name: s.name,
      status_type: 'project_task',
      item_type: 'project_task',
      is_closed: s.is_closed,
      order_number: s.display_order,
      color: null, // Standard statuses don't have colors
      icon: null,
      created_at: s.created_at,
      updated_at: s.updated_at,
    }));
  } catch (error) {
    const expected = projectTaskStatusActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

/**
 * Create a new status in tenant's library
 */
export const createTenantProjectStatus = withAuth(async (
  user,
  { tenant },
  statusData: { name: string; is_closed: boolean; color?: string; icon?: string }
): Promise<IStatus | ProjectTaskStatusActionError> => {
  try {
    // RBAC check
    if (!await hasPermission(user, 'project', 'update')) {
      throw new Error('Permission denied: Cannot update project');
    }

    const { knex } = await createTenantKnex();

    return await withTransaction(knex, async (trx) => {
      await lockProjectTaskStatusLibrary(trx, tenant);

    // Get next order number - filter by status_type since that's what the constraint uses
    const maxOrder = await tenantScopedTable(trx, 'statuses', tenant)
      .where({ status_type: 'project_task' })
      .max('order_number as max')
      .first();

    const orderNumber = (maxOrder?.max ?? 0) + 1;

    console.log(`[DEBUG] Max order: ${maxOrder?.max}, Next order: ${orderNumber}`);

    const [status] = await tenantScopedTable(trx, 'statuses', tenant)
      .insert({
        tenant,
        item_type: 'project_task',
        status_type: 'project_task',
        name: statusData.name,
        is_closed: statusData.is_closed,
        order_number: orderNumber,
        color: statusData.color,
        icon: statusData.icon,
        created_at: new Date().toISOString()
      })
      .returning('*');

      return status;
      // Advisory lock automatically released at transaction end
    });
  } catch (error) {
    const expected = projectTaskStatusActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

/**
 * Update a status in tenant's library
 */
export const updateTenantProjectStatus = withAuth(async (
  user,
  { tenant },
  statusId: string,
  updates: { name?: string; is_closed?: boolean; color?: string; icon?: string }
): Promise<void | ProjectTaskStatusActionError> => {
  try {
    // RBAC check
    if (!await hasPermission(user, 'project', 'update')) {
      throw new Error('Permission denied: Cannot update project');
    }

    const { knex } = await createTenantKnex();

    await tenantScopedTable(knex, 'statuses', tenant)
      .where({ status_id: statusId, status_type: 'project_task' })
      .update(updates);
  } catch (error) {
    const expected = projectTaskStatusActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

export const validateTenantProjectStatusDeletion = withAuth(async (
  user,
  { tenant },
  statusId: string
): Promise<DeletionValidationResult> => {
  if (!await hasPermission(user, 'project', 'update')) {
    return {
      canDelete: false,
      code: 'PERMISSION_DENIED',
      message: 'Permission denied: Cannot update project',
      dependencies: [],
      alternatives: []
    };
  }

  const { knex } = await createTenantKnex();

  return withTransaction(knex, async (trx) => (
    buildTenantProjectStatusDeletionValidation(trx, tenant, statusId)
  ));
});

/**
 * Delete a status from tenant's library
 */
export const deleteTenantProjectStatus = withAuth(async (
  user,
  { tenant },
  statusId: string
): Promise<void | ProjectTaskStatusActionError> => {
  try {
    // RBAC check
    if (!await hasPermission(user, 'project', 'update')) {
      throw new Error('Permission denied: Cannot update project');
    }

    const { knex } = await createTenantKnex();

    return await withTransaction(knex, async (trx) => {
      const validation = await buildTenantProjectStatusDeletionValidation(trx, tenant, statusId);
    if (!validation.canDelete) {
      const dependencyDetails = validation.dependencies
        .map((dependency) => dependency.description)
        .filter(Boolean)
        .join(' ');
      throw new Error([validation.message, dependencyDetails].filter(Boolean).join(' '));
    }

    // Delete the status
      await tenantScopedTable(trx, 'statuses', tenant)
        .where({ status_id: statusId, status_type: 'project_task' })
        .del();
    });
  } catch (error) {
    const expected = projectTaskStatusActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

/**
 * Reorder tenant's project task statuses
 */
export const reorderTenantProjectStatuses = withAuth(async (
  user,
  { tenant },
  statusOrder: Array<{ status_id: string; order_number: number }>
): Promise<void | ProjectTaskStatusActionError> => {
  try {
    // RBAC check
    if (!await hasPermission(user, 'project', 'update')) {
      throw new Error('Permission denied: Cannot update project');
    }

    const { knex } = await createTenantKnex();

    return await withTransaction(knex, async (trx) => {
      await lockProjectTaskStatusLibrary(trx, tenant);
      if (statusOrder.length === 0) return;
      const ids = new Set(statusOrder.map(row => row.status_id));
      const positions = new Set(statusOrder.map(row => row.order_number));
      if (ids.size !== statusOrder.length || positions.size !== statusOrder.length ||
          statusOrder.some(row => !Number.isInteger(row.order_number) || row.order_number < 0 || row.order_number > 2147483647)) {
        throw new Error('Cannot reorder project task statuses with duplicate or invalid positions');
      }
      const existing = await tenantScopedTable(trx, 'statuses', tenant)
        .where({ status_type: 'project_task' }).select('status_id', 'order_number').forUpdate();
      const existingIds = new Set(existing.map(row => row.status_id));
      if (statusOrder.some(row => !existingIds.has(row.status_id))) throw new Error('Project task status not found');
      if (existing.some(row => !ids.has(row.status_id) && positions.has(row.order_number))) {
        throw new Error('Cannot reorder project task statuses into an occupied position');
      }
      const maximum = Math.max(0, ...existing.map(row => Number(row.order_number)), ...positions);
      if (maximum + statusOrder.length > 2147483647) throw new Error('Cannot reorder project task statuses beyond the supported position range');
      // The order index is immediate, so release every affected position before
      // assigning final values. Temporary values are invisible outside this transaction.
      for (let index = 0; index < statusOrder.length; index++) {
        await tenantScopedTable(trx, 'statuses', tenant)
          .where({ status_id: statusOrder[index].status_id, status_type: 'project_task' })
          .update({ order_number: maximum + index + 1 });
      }
      for (const { status_id, order_number } of statusOrder) {
        await tenantScopedTable(trx, 'statuses', tenant)
          .where({
            status_id,
            status_type: 'project_task'
          })
          .update({ order_number });
      }
    });
  } catch (error) {
    const expected = projectTaskStatusActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});
