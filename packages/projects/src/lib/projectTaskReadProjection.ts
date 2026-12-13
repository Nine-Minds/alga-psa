import type { Knex } from 'knex';
import type { IProjectTask } from '@alga-psa/types';
import { tenantDb } from '@alga-psa/db';
import {
  coManagedColumnHidden,
  coManagedHiddenColumns,
  coManagedProjectFamilyMask,
  CO_MANAGED_TASK_COLUMNS,
  CO_MANAGED_TASK_FIELD_DEPENDENCIES,
  coManagedRedactionsWithDependencies,
} from '@alga-psa/co-managed/projectFieldMask';
import { CO_MANAGED_ASSIGNEE_NAME_ALIASES } from '@alga-psa/co-managed/sharedWorkProjection';

function tenantScopedTable(conn: Knex | Knex.Transaction, table: string, tenant: string): Knex.QueryBuilder {
  return tenantDb(conn, tenant).table(table);
}

const PROJECT_TASK_SELECTED_FIELDS = [
  'tenant', 'task_id', 'phase_id', 'task_name', 'description', 'description_rich_text', 'assigned_to',
  'assigned_team_id', 'estimated_hours', 'actual_hours', 'project_status_mapping_id', 'created_at', 'updated_at',
  'wbs_code', 'order_key', 'start_date', 'due_date', 'priority_id', 'task_type_key', 'service_id',
] as const;

// Every selected column participates in masking, including columns without display aliases.
const PROJECT_TASK_MASK_COLUMNS = {
  ...Object.fromEntries(PROJECT_TASK_SELECTED_FIELDS.map((field) => [field, []])),
  ...CO_MANAGED_TASK_COLUMNS,
};

/**
 * The task columns a reader's redactions hide. This is the same decision the SQL projection uses to null a
 * column, including redactions expressed through display aliases and source fields (e.g. a hidden
 * `project_status_mapping_id` also hides `status_name`).
 */
export function projectTaskHiddenColumns(redactedFields: readonly string[]): Set<string> {
  const effectiveRedactions = coManagedRedactionsWithDependencies(
    redactedFields, 'project_tasks', CO_MANAGED_TASK_FIELD_DEPENDENCIES, PROJECT_TASK_MASK_COLUMNS,
  );
  return coManagedHiddenColumns(effectiveRedactions, 'project_tasks', PROJECT_TASK_MASK_COLUMNS);
}

export async function loadAuthorizedProjectTasks(
  trx: Knex.Transaction,
  tenant: string,
  projectId: string,
  redactedFields: string[],
  taskIds?: string[],
): Promise<Array<IProjectTask & {
  assigned_to_name: string | null;
  project_id: string;
  status_name: string | null;
  is_closed: boolean | null;
  status_color: string | null;
  priority_name: string | null;
  priority_color: string | null;
}>> {
  const effectiveRedactions = coManagedRedactionsWithDependencies(
    redactedFields, 'project_tasks', CO_MANAGED_TASK_FIELD_DEPENDENCIES, PROJECT_TASK_MASK_COLUMNS,
  );
  const mask = coManagedProjectFamilyMask(effectiveRedactions, 'project_task');
  if (mask.dropRow) return [];
  const hidden = projectTaskHiddenColumns(redactedFields);
  if (mask.body) {
    hidden.add('description');
    hidden.add('description_rich_text');
  }
  const maskColumn = (field: string, type: string) => hidden.has(field)
    ? trx.raw(`NULL::${type} as ??`, [field])
    : `project_tasks.${field}`;
  const db = tenantDb(trx, tenant);
  if (taskIds && taskIds.length === 0) return [];
  const query = tenantScopedTable(trx, 'project_tasks', tenant);
  db.tenantJoin(query, 'project_phases', 'project_tasks.phase_id', 'project_phases.phase_id');
  db.tenantJoin(query, 'users', 'project_tasks.assigned_to', 'users.user_id', { type: 'left' });
  db.tenantJoin(query, 'project_status_mappings as psm', 'project_tasks.project_status_mapping_id', 'psm.project_status_mapping_id', {
    type: 'left',
    on: (join) => join.andOn('psm.project_id', '=', 'project_phases.project_id')
      .andOn(function () { this.onNull('psm.phase_id').orOn('psm.phase_id', '=', 'project_tasks.phase_id'); }),
  });
  db.tenantJoin(query, 'statuses as cs', 'psm.status_id', 'cs.status_id', { type: 'left' });
  db.tenantJoin(query, 'standard_statuses as ss', 'psm.standard_status_id', 'ss.standard_status_id', { type: 'left' });
  db.tenantJoin(query, 'priorities', 'project_tasks.priority_id', 'priorities.priority_id', { type: 'left' });
  const taskName = mask.title
    ? trx.raw('?::text as task_name', [mask.neutralTitle])
    : maskColumn('task_name', 'text');
  const assignedNameHidden = hidden.has('assigned_to') || hidden.has('assigned_team_id') ||
    coManagedColumnHidden(effectiveRedactions, 'project_tasks', 'assigned_to_name', CO_MANAGED_ASSIGNEE_NAME_ALIASES);
  const assignedName = assignedNameHidden
    ? trx.raw('NULL::text as assigned_to_name')
    : trx.raw("CONCAT(users.first_name, ' ', users.last_name) as assigned_to_name");
  const maskedDerived = (field: string, expression: string, type: 'text' | 'boolean') => hidden.has(field)
    ? trx.raw(`NULL::${type} as ??`, [field])
    : trx.raw(`${expression} as ??`, [field]);
  query.where('project_phases.project_id', projectId);
  if (taskIds) query.whereIn('project_tasks.task_id', taskIds);
  const rows = await query
    .select(
      ...PROJECT_TASK_SELECTED_FIELDS.filter((field) => field !== 'task_name').map((field) => maskColumn(field, field === 'estimated_hours' || field === 'actual_hours' ? 'numeric' :
        ['created_at', 'updated_at', 'start_date', 'due_date'].includes(field) ? 'timestamptz' : 'text')),
      taskName,
      'project_phases.project_id as project_id',
      assignedName,
      maskedDerived('status_name', 'COALESCE(psm.custom_name, cs.name, ss.name)', 'text'),
      maskedDerived('is_closed', 'CASE WHEN psm.project_status_mapping_id IS NULL THEN NULL ELSE COALESCE(cs.is_closed, ss.is_closed, false) END', 'boolean'),
      maskedDerived('status_color', 'cs.color', 'text'),
      maskedDerived('priority_name', 'priorities.priority_name', 'text'),
      maskedDerived('priority_color', 'priorities.color', 'text'),
    )
    .orderBy(hidden.has('wbs_code') ? 'project_tasks.task_id' : 'project_tasks.wbs_code') as Array<IProjectTask & {
      assigned_to_name: string | null;
      project_id: string;
      status_name: string | null;
      is_closed: boolean | null;
      status_color: string | null;
      priority_name: string | null;
      priority_color: string | null;
    }>;
  if (!hidden.has('wbs_code')) {
    rows.sort((a, b) => {
      const left = a.wbs_code.split('.').map(Number), right = b.wbs_code.split('.').map(Number);
      for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
        if ((left[i] ?? 0) !== (right[i] ?? 0)) return (left[i] ?? 0) - (right[i] ?? 0);
      }
      return 0;
    });
  }
  return rows;
}

