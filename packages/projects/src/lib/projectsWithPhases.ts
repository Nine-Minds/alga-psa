import type { Knex } from 'knex';
import { hasPermission } from '@alga-psa/auth/rbac';
import { tenantDb, withTransaction } from '@alga-psa/db';
import {
  coManagedProjectFamilyMask,
  projectStatusesHidden,
} from '@alga-psa/co-managed/projectFieldMask';
import type { IProject, IUser, IUserWithRoles, ProjectPhaseStatus, ProjectWithPhases } from '@alga-psa/types';
import { permissionError } from '@alga-psa/ui/lib/errorHandling';
import type { ActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { compareWbsCodes } from './orderingUtils';
import { projectPhaseNumberHidden } from './projectPhaseReadProjection';
import { isProjectChildFieldRedacted, loadAuthorizedProjectProjections } from './projectReadProjection';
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

/**
 * All projects the user may read, each with its phases and their statuses. The body of the
 * `getProjectsWithPhases` action, shared with the batched reference-list loader so both return
 * exactly the same thing for the same user: a `project:read` denial comes back as a permission
 * error, and the list is loaded through the shared SQL-masked project loader (unreadable and identity-redacted projects dropped, hidden columns never selected). Other failures throw.
 */
export async function loadProjectsWithPhases(
  knex: Knex,
  tenant: string,
  user: IUserWithRoles
): Promise<ProjectWithPhases[] | ActionPermissionError> {
  const denied = await checkPermission(user, 'project', 'read', knex);
  if (denied) return denied;

  return await withTransaction(knex, async (trx: Knex.Transaction) => {
    const projectIds = await tenantScopedTable(trx, 'projects', tenant)
      .orderBy('project_name')
      .select<Array<Pick<IProject, 'project_id'>>>('project_id');
    const authorizedProjects = await loadAuthorizedProjectProjections(
      trx, tenant, user as IUserWithRoles, projectIds.map((row) => row.project_id)
    );
    const redactionsByProject = new Map(authorizedProjects.map(({ project, redactedFields }) => [project.project_id, redactedFields]));
    const phaseGroups = new Map<string, { redactedFields: string[]; projectIds: string[] }>();
    const statusProjectIds: string[] = [];
    for (const { project, redactedFields } of authorizedProjects) {
      if (!projectStatusesHidden(redactedFields)) statusProjectIds.push(project.project_id);
      const mask = coManagedProjectFamilyMask(redactedFields, 'project_phase');
      if (mask.dropRow) continue;
      const key = JSON.stringify(redactedFields.slice().sort());
      const group = phaseGroups.get(key) ?? { redactedFields, projectIds: [] };
      group.projectIds.push(project.project_id);
      phaseGroups.set(key, group);
    }
    if (authorizedProjects.length === 0) return [];
    const phases: Array<{ phase_id: string; project_id: string; phase_name: string; wbs_code: string }> = [];
    for (const group of phaseGroups.values()) {
      const mask = coManagedProjectFamilyMask(group.redactedFields, 'project_phase');
      const wbsHidden = projectPhaseNumberHidden(group.redactedFields);
      const query = tenantScopedTable(trx, 'project_phases', tenant)
        .whereIn('project_id', group.projectIds)
        .select(
          'phase_id', 'project_id',
          mask.title ? trx.raw('?::text as phase_name', [mask.neutralTitle]) : 'phase_name',
          wbsHidden ? trx.raw('NULL::text as wbs_code') : 'wbs_code'
        )
        .orderBy('phase_id');
      const rows = await query as typeof phases;
      if (!wbsHidden) rows.sort((a, b) => compareWbsCodes(a.wbs_code ?? '', b.wbs_code ?? ''));
      phases.push(...rows);
    }
    let statusMappings: Array<{ mapping_id: string; project_id: string; phase_id: string | null; name: string; is_closed: boolean; display_order: number }> = [];
    if (statusProjectIds.length > 0) {
      const db = tenantDb(trx, tenant);
      const statusQuery = tenantScopedTable(trx, 'project_status_mappings as psm', tenant);
      db.tenantJoin(statusQuery, 'standard_statuses as ss', 'psm.standard_status_id', 'ss.standard_status_id', { type: 'left' });
      db.tenantJoin(statusQuery, 'statuses as s', 'psm.status_id', 's.status_id', { type: 'left' });
      statusMappings = await statusQuery.whereIn('psm.project_id', statusProjectIds)
        .select(
          'psm.project_status_mapping_id as mapping_id', 'psm.project_id', 'psm.phase_id',
          trx.raw('COALESCE(psm.custom_name, s.name, ss.name) as name'),
          trx.raw('COALESCE(s.is_closed, ss.is_closed, false) as is_closed'), 'psm.display_order'
        ).orderBy('psm.display_order') as typeof statusMappings;
    }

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
      const redactedFields = redactionsByProject.get(m.project_id) ?? [];
      if (projectStatusesHidden(redactedFields)) continue;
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
        wbs_code: phase.wbs_code ?? '',
        statuses: phaseStatuses,
      });
      phasesByProject.set(phase.project_id, list);
    }

    return authorizedProjects.map(({ project: p, redactedFields }) => ({
      project_id: p.project_id,
      project_name: p.project_name ?? '',
      is_inactive: p.is_inactive,
      phases: (phasesByProject.get(p.project_id) || []).flatMap((phase) => {
        const mask = coManagedProjectFamilyMask(redactedFields, 'project_phase');
        // A phase whose name is hidden cannot be offered in a picker at all; a hidden number reads blank.
        if (mask.dropRow || mask.title) return [];
        return [{
          ...phase,
          phase_name: phase.phase_name,
          statuses: projectStatusesHidden(redactedFields) ? [] : phase.statuses.map((status) =>
            isProjectChildFieldRedacted(redactedFields, 'statuses', 'is_closed')
              || isProjectChildFieldRedacted(redactedFields, 'standard_statuses', 'is_closed')
              ? { ...status, is_closed: false } : status),
        }];
      }),
    }));
  });
}
