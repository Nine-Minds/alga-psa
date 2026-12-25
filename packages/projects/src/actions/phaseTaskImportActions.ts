'use server';

import { Knex } from 'knex';
import { createTenantKnex, tenantDb } from '@alga-psa/db';
import { withTransaction } from '@alga-psa/shared/db';
import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { unparseCSV } from '@alga-psa/core';
import ProjectModel from '@alga-psa/projects/models/project';
import type { IImportReferenceData, IProjectPhase, IUserWithRoles, MappableTaskField } from '@alga-psa/types';
import { assertProjectReadAllowed } from '../lib/projectReadAuthorization';
import { buildStatusLookupFromMappings, type ImportStatusMappingRow } from '../lib/recordsImport/projectTaskImportRows';

function tenantScopedTable(
  conn: Knex | Knex.Transaction,
  table: string,
  tenant: string,
): Knex.QueryBuilder {
  return tenantDb(conn, tenant).table(table);
}

async function getImportStatusReferenceData(
  trx: Knex | Knex.Transaction,
  tenant: string,
  projectId: string
): Promise<{
  statusMappings: ImportStatusMappingRow[];
  statusLookup: Record<string, string>;
  statusLookupByPhase: Record<string, Record<string, string>>;
}> {
  const db = tenantDb(trx, tenant);
  const statusMappingsQuery = tenantScopedTable(trx, 'project_status_mappings as psm', tenant)
    .where({ 'psm.project_id': projectId })
    .select(
      'psm.*',
      trx.raw('COALESCE(psm.custom_name, s.name, ss.name) as status_name'),
      trx.raw('COALESCE(psm.custom_name, s.name, ss.name) as name'),
      trx.raw('COALESCE(s.is_closed, ss.is_closed, false) as is_closed')
    )
    .orderBy('psm.display_order');
  db.tenantJoin(statusMappingsQuery, 'standard_statuses as ss', 'psm.standard_status_id', 'ss.standard_status_id', { type: 'left' });
  db.tenantJoin(statusMappingsQuery, 'statuses as s', 'psm.status_id', 's.status_id', { type: 'left' });

  const [phases, statusMappings] = await Promise.all([
    ProjectModel.getPhases(trx, tenant, projectId),
    statusMappingsQuery,
  ]) as [IProjectPhase[], ImportStatusMappingRow[]];

  const defaultMappings = statusMappings.filter((mapping) => !mapping.phase_id);
  const statusLookup = buildStatusLookupFromMappings(defaultMappings);
  const statusLookupByPhase: Record<string, Record<string, string>> = {};

  phases.forEach((phase) => {
    const phaseMappings = statusMappings.filter((mapping) => mapping.phase_id === phase.phase_id);
    const effectiveMappings = phaseMappings.length > 0 ? phaseMappings : defaultMappings;
    statusLookupByPhase[phase.phase_name.toLowerCase().trim()] = buildStatusLookupFromMappings(
      effectiveMappings
    );
  });

  return {
    statusMappings,
    statusLookup,
    statusLookupByPhase,
  };
}

/**
 * Generate a CSV template for phase/task import with sample data
 */
export async function generatePhaseTaskCSVTemplate(): Promise<string> {
  const templateData = [
    {
      phase_name: 'Planning',
      task_name: 'Gather Requirements',
      task_description: 'Collect and document client requirements',
      assigned_to: 'John Smith',
      estimated_hours: '16',
      start_date: '2024-02-12',
      due_date: '2024-02-15',
      priority: 'High',
      service: 'Consulting',
      task_type: 'task',
      status: 'To Do',
      tags: 'discovery,client',
    },
    {
      phase_name: 'Planning',
      task_name: 'Create Wireframes',
      task_description: 'Design initial wireframes for review',
      assigned_to: 'Sarah Johnson',
      estimated_hours: '8',
      due_date: '2024-02-20',
      priority: 'Medium',
      service: 'Design',
      task_type: 'task',
      status: 'To Do',
      tags: 'design',
    },
    {
      phase_name: 'Development',
      task_name: 'Build API',
      task_description: 'Implement REST API endpoints',
      assigned_to: 'Mike Wilson, Sarah Johnson',  // First = primary, rest = additional agents
      estimated_hours: '40',
      due_date: '2024-03-15',
      priority: 'High',
      service: 'Development',
      task_type: 'task',
      status: 'In Progress',
      tags: 'backend,api',
    },
    {
      phase_name: 'Development',
      task_name: 'Frontend Components',
      task_description: 'Create React UI components',
      assigned_to: 'Tom Brown',
      estimated_hours: '32',
      due_date: '2024-03-20',
      priority: 'Medium',
      service: 'Development',
      task_type: 'task',
      status: 'In Progress',
      tags: 'frontend',
    },
    {
      phase_name: '',
      task_name: 'Review Documentation',
      task_description: 'Final documentation review before delivery',
      assigned_to: 'John Smith',
      estimated_hours: '4',
      due_date: '2024-03-25',
      priority: 'Low',
      service: '',
      task_type: 'task',
      status: '',
      tags: 'docs',
    },
  ];

  const fields: MappableTaskField[] = [
    'phase_name',
    'task_name',
    'task_description',
    'assigned_to',
    'estimated_hours',
    'start_date',
    'due_date',
    'priority',
    'service',
    'task_type',
    'status',
    'tags',
  ];

  return unparseCSV(templateData, fields);
}

/**
 * Fetch all reference data needed for import in a single transaction.
 * Returns both full objects (for dropdowns) and lookup maps (for validation).
 * This eliminates multiple connection acquisitions during import.
 */
export const getImportReferenceData = withAuth(async (
  user,
  { tenant },
  projectId?: string
): Promise<IImportReferenceData> => {
  // Returns the tenant's active internal users with their email addresses, plus
  // priorities, services, phases and statuses. It needs the same read gate as the
  // projects it feeds — being authenticated is not enough to enumerate staff.
  if (!await hasPermission(user, 'project', 'read')) {
    throw new Error('Permission denied: Cannot read project import reference data');
  }

  const { knex: db } = await createTenantKnex();

  return await withTransaction(db, async (trx: Knex.Transaction) => {
    // The phases and statuses below belong to one project, so the caller has to
    // be allowed to read that project and not merely projects in general.
    if (projectId && tenant) {
      await assertProjectReadAllowed(trx, tenant, user as IUserWithRoles, projectId);
    }

    // Fetch all reference data in parallel within the same transaction
    const [users, priorities, services, phases, statusReferenceData] = await Promise.all([
      // Users (only active internal/MSP agents - exclude client portal users)
      tenantScopedTable(trx, 'users', tenant)
        .select('user_id', 'username', 'first_name', 'last_name', 'email', 'user_type', 'is_inactive', 'tenant')
        .where('is_inactive', false)
        .where('user_type', 'internal')
        .orderBy(['first_name', 'last_name']),

      // Priorities for project_task
      tenantScopedTable(trx, 'priorities', tenant)
        .select('priority_id', 'priority_name')
        .where('item_type', 'project_task')
        .orderBy('order_number'),

      // Active services
      tenantScopedTable(trx, 'service_catalog', tenant)
        .select('service_id', 'service_name')
        .where('is_active', true)
        .orderBy('service_name'),

      // Existing phases for the project (used as fallback phase options)
      projectId && tenant
        ? ProjectModel.getPhases(trx, tenant, projectId).then(rows =>
            rows.map(row => ({ phase_id: row.phase_id, phase_name: row.phase_name }))
          )
        : Promise.resolve([] as Array<{ phase_id: string; phase_name: string }>),

      projectId && tenant
        ? getImportStatusReferenceData(trx, tenant, projectId)
        : Promise.resolve({
            statusMappings: [],
            statusLookup: {},
            statusLookupByPhase: {},
          }),
    ]);

    // Build lookup maps (case-insensitive)
    const userLookup: Record<string, string> = {};
    users.forEach((user: { user_id: string; first_name: string; last_name: string }) => {
      const fullName = `${user.first_name} ${user.last_name}`.toLowerCase().trim();
      userLookup[fullName] = user.user_id;
    });

    const priorityLookup: Record<string, string> = {};
    priorities.forEach((priority: { priority_id: string; priority_name: string }) => {
      priorityLookup[priority.priority_name.toLowerCase().trim()] = priority.priority_id;
    });

    const serviceLookup: Record<string, string> = {};
    services.forEach((service: { service_id: string; service_name: string }) => {
      serviceLookup[service.service_name.toLowerCase().trim()] = service.service_id;
    });

    return {
      users,
      priorities,
      services,
      phases,
      statusMappings: statusReferenceData.statusMappings as IImportReferenceData['statusMappings'],
      userLookup,
      priorityLookup,
      serviceLookup,
      statusLookup: statusReferenceData.statusLookup,
      statusLookupByPhase: statusReferenceData.statusLookupByPhase,
    };
  });
});
