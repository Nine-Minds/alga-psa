import type { Knex } from 'knex';
import { hasPermission } from '@alga-psa/auth/rbac';
import { tenantDb, withTransaction } from '@alga-psa/db';
import type { IProject, IUser, IUserWithRoles, ProjectPhaseStatus, ProjectWithPhases } from '@alga-psa/types';
import { permissionError } from '@alga-psa/ui/lib/errorHandling';
import type { ActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { createProjectReadAuthorizer } from './projectReadAuthorization';
import { authorizeAndProjectProjectRecords, isProjectChildFieldRedacted } from './projectReadProjection';
import { projectReadProjection } from './projectListProjection';
import {
  createRecordProjectionPolicy,
  PROJECT_PHASE_RECORD_SOURCE,
  PROJECT_RECORD_SOURCE,
  PROJECT_STATUS_MAPPING_SOURCE,
} from '@alga-psa/authorization/recordProjectionDescriptors';
import { tenantScopedTable } from './tenantScopedTable';

// Plain (non-'use server') helpers behind the project read actions. They are not server actions
// themselves, so nothing here is callable from the browser: a caller supplies the authenticated
// user and tenant, as the withAuth wrappers do.

// A frame plus the raw resource and action does not translate, so the pairs the
// code actually uses each name their own whole sentence.
const PERMISSION_MESSAGE_KEYS: Record<string, string> = {
    'project:create': 'projects:errors.permissions.createProject',
    'project:read': 'projects:errors.permissions.readProject',
    'project:update': 'projects:errors.permissions.updateProject',
    'project:delete': 'projects:errors.permissions.deleteProject',
};

export async function checkPermission(user: IUser, resource: string, action: string, knexConnection?: Knex | Knex.Transaction): Promise<ActionPermissionError | null> {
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

/** The projects the caller may read, each with the redaction set the kernel decided for it. */
export async function decideAuthorizedProjects<T extends Partial<IProject>>(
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
export async function filterAuthorizedProjects<T extends Partial<IProject>>(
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


/**
 * All projects the user may read, each with its phases and their statuses. The body of the
 * `getProjectsWithPhases` action, shared with the batched reference-list loader so both return
 * exactly the same thing for the same user: a `project:read` denial comes back as a permission
 * error, and the list is narrowed by the per-project read authorizer (whole-redacted projects dropped, redacted fields blanked). Other failures throw.
 */
export async function loadProjectsWithPhases(
  knex: Knex,
  tenant: string,
  user: IUserWithRoles
): Promise<ProjectWithPhases[] | ActionPermissionError> {
  const denied = await checkPermission(user, 'project', 'read', knex);
  if (denied) return denied;

  return await withTransaction(knex, async (trx: Knex.Transaction) => {
    const db = tenantDb(trx, tenant);
    const projectRows: IProject[] = await tenantScopedTable(trx, 'projects', tenant)
      .select('project_id', 'project_name', 'is_inactive', 'client_id', 'assigned_to')
      .orderBy('project_name');
    const authorizeProjectRead = await createProjectReadAuthorizer(trx, tenant, user);
    const projectDecisions = await Promise.all(projectRows.map((project) => authorizeProjectRead(project)));
    const authorizedProjects = projectRows.flatMap((project, index) => {
      const decision = projectDecisions[index];
      const projected = decision.allowed ? projectReadProjection(project, decision.redactedFields) : null;
      return projected ? [{ project: projected, decision }] : [];
    });
    const projectIds = authorizedProjects.map(({ project }) => project.project_id);
    if (projectIds.length === 0) return [];

    const statusMappingsQuery = tenantScopedTable(trx, 'project_status_mappings as psm', tenant)
      .whereIn('psm.project_id', projectIds);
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

    const [phases, statusMappings] = await Promise.all([
      tenantScopedTable(trx, 'project_phases', tenant)
        .select('phase_id', 'project_id', 'phase_name', 'wbs_code')
        .whereIn('project_id', projectIds)
        .orderBy('wbs_code'),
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

    return authorizedProjects.map(({ project, decision }) => {
      const policy = createRecordProjectionPolicy(decision.redactedFields, PROJECT_RECORD_SOURCE);
      // A rule on the closed flag alone leaves the status listed, reported as not closed.
      const statusNamePolicy = createRecordProjectionPolicy(
        decision.redactedFields.filter((field) => field !== 'is_closed' && !field.endsWith('.is_closed')), PROJECT_RECORD_SOURCE);
      const statusLabelHidden =
        isProjectChildFieldRedacted(decision.redactedFields, 'project_status_mappings', 'project_status_mapping_id')
        || isProjectChildFieldRedacted(decision.redactedFields, 'project_status_mappings', 'custom_name')
        || isProjectChildFieldRedacted(decision.redactedFields, 'statuses', 'name')
        || isProjectChildFieldRedacted(decision.redactedFields, 'standard_statuses', 'name');
      const statusClosedHidden =
        !policy.readable('is_closed', PROJECT_STATUS_MAPPING_SOURCE)
        || isProjectChildFieldRedacted(decision.redactedFields, 'statuses', 'is_closed')
        || isProjectChildFieldRedacted(decision.redactedFields, 'standard_statuses', 'is_closed');
      return {
        project_id: project.project_id,
        project_name: project.project_name ?? '',
        is_inactive: project.is_inactive ?? false,
        phases: (phasesByProject.get(project.project_id) || []).flatMap((phase) => {
          const visible = policy.project(phase, PROJECT_PHASE_RECORD_SOURCE);
          if (!visible?.phase_id
            || isProjectChildFieldRedacted(decision.redactedFields, 'project_phases', 'phase_name')) return [];
          return [{
            phase_id: visible.phase_id,
            phase_name: visible.phase_name ?? '',
            wbs_code: isProjectChildFieldRedacted(decision.redactedFields, 'project_phases', 'wbs_code') ? '' : visible.wbs_code ?? '',
            statuses: statusLabelHidden ? [] : phase.statuses.flatMap(status => {
              const named = statusNamePolicy.project(status, PROJECT_STATUS_MAPPING_SOURCE);
              return named?.mapping_id && named.name
                ? [{
                  mapping_id: named.mapping_id,
                  name: named.name,
                  is_closed: !statusClosedHidden && status.is_closed,
                }]
                : [];
            }),
          }];
        }),
      };
    });
  });
}
