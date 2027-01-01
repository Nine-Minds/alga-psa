import { omitHiddenCommercialColumns } from './projectCommercialColumns';
import type { Knex } from 'knex';
import type { IProjectTask } from '@alga-psa/types';
import { projectFamilyFieldNames } from '@alga-psa/types';
import { tenantDb } from '@alga-psa/db';
import {
  coManagedColumn,
  coManagedColumnHidden,
  coManagedHiddenColumns,
  coManagedProjectFamilyMask,
  CO_MANAGED_TASK_COLUMNS,
  PROJECT_TASK_STATUS_HIDING_ALIASES,
  type CoManagedColumnSpec,
} from '@alga-psa/co-managed/projectFieldMask';
import { recordReadFieldAliases } from '@alga-psa/authorization/recordProjection';
import { projectTaskRelatedReadMask } from './projectTaskRelatedRead';
import { CO_MANAGED_ASSIGNEE_NAME_ALIASES } from '@alga-psa/co-managed/sharedWorkProjection';

function tenantScopedTable(conn: Knex | Knex.Transaction, table: string, tenant: string): Knex.QueryBuilder {
  return tenantDb(conn, tenant).table(table);
}

const PROJECT_TASK_SELECTED_FIELDS = [
  'tenant', 'task_id', 'phase_id', 'task_name', 'description', 'description_rich_text', 'assigned_to',
  'assigned_team_id', 'estimated_hours', 'actual_hours', 'project_status_mapping_id', 'created_at', 'updated_at',
  'wbs_code', 'order_key', 'start_date', 'due_date', 'priority_id', 'task_type_key', 'service_id',
] as const;

// Every selected column participates in masking, including columns without display aliases. Each column answers
// to every spelling in the shared project alias table plus the kernel's canonical spellings (e.g.
// `fields.values.description_rich_text`), so no reader keeps its own alias list. A derived display value depends on
// the column it is read from: hiding the source hides it (the descriptors' `dependsOn` is the one dependency engine).
const taskColumn = (field: string, sources: readonly string[] = [], dependsOn?: CoManagedColumnSpec[string][]) => {
  const main = CO_MANAGED_TASK_COLUMNS[field];
  return coManagedColumn('project_tasks', field, [
    ...(main?.sources ?? []), ...projectFamilyFieldNames('project_tasks', field), ...recordReadFieldAliases('task', field), ...sources,
  ], { required: main?.required, dependsOn: [...(main?.dependsOn ?? []), ...(dependsOn ?? [])] });
};
const statusMapping = taskColumn('project_status_mapping_id', PROJECT_TASK_STATUS_HIDING_ALIASES);
const priorityId = taskColumn('priority_id', ['priority', 'priorities', 'priority_name', 'priority_color', 'priorityColor', 'priorityId']);
const statusName = taskColumn('status_name', ['statusName', 'status'], [statusMapping]);
const priorityName = taskColumn('priority_name', ['priorityName', 'priority'], [priorityId]);
const PROJECT_TASK_MASK_COLUMNS: CoManagedColumnSpec = {
  ...Object.fromEntries(PROJECT_TASK_SELECTED_FIELDS.map((field) => [field, taskColumn(field)])),
  ...Object.fromEntries(Object.keys(CO_MANAGED_TASK_COLUMNS).map((field) => [field, taskColumn(field)])),
  wbs_code: taskColumn('wbs_code', ['wbsCode', 'project_task.wbs_code']),
  project_status_mapping_id: statusMapping,
  priority_id: priorityId,
  assigned_to: taskColumn('assigned_to', ['assignee', 'assignee_name', 'assigned_to_name', 'users', 'teams']),
  assigned_team_id: taskColumn('assigned_team_id', ['assignee', 'assigned_to_name', 'teams']),
  status_name: statusName,
  is_closed: taskColumn('is_closed', ['isClosed', 'closed'], [statusName]),
  status_color: taskColumn('status_color', ['statusColor', 'color'], [statusMapping]),
  priority_name: priorityName,
  priority_color: taskColumn('priority_color', ['priorityColor', 'color'], [priorityName]),
};

/**
 * The task columns a reader's redactions hide. This is the same decision the SQL projection uses to null a
 * column, including redactions expressed through display aliases and source fields (e.g. a hidden
 * `project_status_mapping_id` also hides `status_name`).
 */
export function projectTaskHiddenColumns(redactedFields: readonly string[]): Set<string> {
  const effectiveRedactions = redactedFields;
  const hidden = coManagedHiddenColumns(effectiveRedactions, PROJECT_TASK_MASK_COLUMNS);
  const mask = coManagedProjectFamilyMask(effectiveRedactions, 'project_task');
  if (mask.title) hidden.add('task_name');
  if (mask.body) {
    hidden.add('description');
    hidden.add('description_rich_text');
  }
  return hidden;
}

/** Field names are policy metadata and contain no stored task values. */
export function projectTaskHiddenFields(redactedFields: readonly string[]): Set<string> {
  const fields = projectTaskHiddenColumns(redactedFields);
  const related = projectTaskRelatedReadMask(redactedFields);
  if (related.checklistHidden) fields.add('checklist_items');
  if (related.resourcesHidden) fields.add('resources');
  if (related.ticketLinksHidden) fields.add('ticket_links');
  if (related.tagsHidden) fields.add('tags');
  if (related.dependenciesHidden) fields.add('dependencies');
  return fields;
}

export async function loadAuthorizedProjectTasks(
  trx: Knex.Transaction,
  tenant: string,
  projectId: string,
  redactedFields: string[],
  taskIds?: string[],
  phaseId?: string,
  /** Narrowing applied in SQL, before any row is read: phases to keep and a cap on the rows returned. */
  options: { phaseIds?: readonly string[]; limit?: number } = {},
): Promise<Array<IProjectTask & {
  assigned_to_name: string | null;
  project_id: string;
  status_name: string | null;
  is_closed: boolean | null;
  status_color: string | null;
  priority_name: string | null;
  priority_color: string | null;
}>> {
  const effectiveRedactions = redactedFields;
  const mask = coManagedProjectFamilyMask(effectiveRedactions, 'project_task');
  if (mask.dropRow) return [];
  const hidden = projectTaskHiddenFields(redactedFields);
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
  if (phaseId !== undefined) query.where('project_tasks.phase_id', phaseId);
  if (options.phaseIds) query.whereIn('project_tasks.phase_id', [...options.phaseIds]);
  if (options.limit !== undefined) query.limit(options.limit);
  const rows = await query
    .select(
      ...PROJECT_TASK_SELECTED_FIELDS.filter((field) => field !== 'task_name').map((field) => maskColumn(field, field === 'estimated_hours' || field === 'actual_hours' ? 'numeric' :
        ['created_at', 'updated_at', 'start_date', 'due_date'].includes(field) ? 'timestamptz' : 'text')),
      taskName,
      'project_phases.project_id as project_id',
      assignedName,
      // This flag depends only on policy, including when the stored mapping is absent.
      ...(hidden.has('project_status_mapping_id') ? [trx.raw('true as status_hidden')] : []),
      maskedDerived('status_name', 'COALESCE(psm.custom_name, cs.name, ss.name)', 'text'),
      maskedDerived('is_closed', 'CASE WHEN psm.project_status_mapping_id IS NULL THEN NULL ELSE COALESCE(cs.is_closed, ss.is_closed, false) END', 'boolean'),
      maskedDerived('status_color', 'cs.color', 'text'),
      maskedDerived('priority_name', 'priorities.priority_name', 'text'),
      maskedDerived('priority_color', 'priorities.color', 'text'),
    )
    .orderByRaw('?? COLLATE "C"', ['project_phases.order_key'])
    .orderBy('project_phases.phase_id')
    .orderByRaw('?? COLLATE "C"', ['project_tasks.order_key'])
    .orderBy('project_tasks.task_id') as Array<IProjectTask & {
      assigned_to_name: string | null;
      project_id: string;
      status_name: string | null;
      is_closed: boolean | null;
      status_color: string | null;
      priority_name: string | null;
      priority_color: string | null;
    }>;
  const hiddenFields = [...hidden];
  const projected = rows.map((row) => omitHiddenCommercialColumns(row, hidden));
  return hiddenFields.length ? projected.map((row) => ({ ...row, hidden_fields: hiddenFields })) : projected;
}
