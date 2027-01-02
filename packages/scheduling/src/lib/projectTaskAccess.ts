/**
 * What the dispatch and schedule lookups may show of a project task. Someone who can open the task's project sees
 * the task with the fields the project decision hides removed. Someone who cannot, but is booked on the task, sees
 * the basic details only. Not a server action: callers supply the authenticated user and tenant.
 */
import type { Knex } from 'knex';
import { hasPermission } from '@alga-psa/auth';
import { createProjectReadDecider } from '@alga-psa/authorization/projectReadAuthorization';
import {
  isProjectChildFieldRedacted,
  isProjectFieldRedacted,
  projectTaskRelationRows,
} from '@alga-psa/authorization/projectTaskRelationVisibility';
import { projectReadableRecord } from '@alga-psa/authorization/recordProjection';
import { tenantDb } from '@alga-psa/db';
import type { IUserWithRoles } from '@alga-psa/types';

/** The basic details of a task, and nothing else, for someone booked on it. */
export interface BookedProjectTaskDetails {
  task_id: string;
  task_name: string | null;
  project_name: string | null;
  client_id: string | null;
  client_name: string | null;
  start_date: Date | string | null;
  due_date: Date | string | null;
  status_name: string | null;
}

/** The fields hidden from a user who can open the project, or null when they cannot open it. */
export async function decideProjectOpen(
  trx: Knex | Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  projectId: string,
): Promise<string[] | null> {
  if (!await hasPermission(user, 'project', 'read', trx)) return null;
  const project = await tenantDb(trx, tenant).table('projects').where({ project_id: projectId }).first();
  if (!project) return null;
  const decide = await createProjectReadDecider(trx, tenant, user);
  const { allowed, redactedFields } = await decide(project);
  return allowed && projectReadableRecord('project', project, redactedFields) ? redactedFields : null;
}

/** Null unless the user is an assignee on a schedule entry for the task. */
export async function loadBookedProjectTaskDetails(
  trx: Knex | Knex.Transaction,
  tenant: string,
  userId: string,
  taskId: string,
): Promise<BookedProjectTaskDetails | null> {
  const db = tenantDb(trx, tenant);

  const bookingQuery = db.table('schedule_entries as se')
    .where({ 'se.work_item_type': 'project_task', 'se.work_item_id': taskId, 'sea.user_id': userId });
  db.tenantJoin(bookingQuery, 'schedule_entry_assignees as sea', 'se.entry_id', 'sea.entry_id');
  if (!await bookingQuery.first('se.entry_id')) return null;

  const taskQuery = db.table('project_tasks as pt')
    .where({ 'pt.task_id': taskId })
    .select(
      'pt.task_id',
      'pt.task_name',
      'pt.start_date',
      'pt.due_date',
      'p.project_name',
      'p.client_id',
      'c.client_name',
      trx.raw('COALESCE(psm.custom_name, s.name, ss.name) as status_name'),
    );
  db.tenantJoin(taskQuery, 'project_phases as pp', 'pt.phase_id', 'pp.phase_id');
  db.tenantJoin(taskQuery, 'projects as p', 'pp.project_id', 'p.project_id');
  db.tenantJoin(taskQuery, 'clients as c', 'p.client_id', 'c.client_id', { type: 'left' });
  db.tenantJoin(taskQuery, 'project_status_mappings as psm', 'pt.project_status_mapping_id', 'psm.project_status_mapping_id', { type: 'left' });
  db.tenantJoin(taskQuery, 'statuses as s', 'psm.status_id', 's.status_id', { type: 'left' });
  db.tenantJoin(taskQuery, 'standard_statuses as ss', 'psm.standard_status_id', 'ss.standard_status_id', { type: 'left' });
  return await taskQuery.first() ?? null;
}

/** The `getWorkItemById` columns of a project task, under their canonical names plus the effective service. */
export interface ProjectTaskWorkItemRow {
  work_item_id: string;
  name: string | null;
  description: string | null;
  type: 'project_task';
  ticket_number: null;
  title: null;
  project_name: string | null;
  phase_name: string | null;
  task_name: string | null;
  phase_id: string;
  project_id: string;
  assigned_user_ids: Array<string | null>;
  additional_user_ids: string[] | null;
  service_id: string | null;
  service_source: string | null;
  service_name: string | null;
}

/** Fields are matched by the names redaction rules use, so the row is projected before the response aliases. */
function projectedTaskWorkItem(row: ProjectTaskWorkItemRow, redactedFields: string[]) {
  const { work_item_id, type, ticket_number, title, phase_id, project_id } = row;
  // Effective service (task → phase → project) so the time entry can prefill it and show where it came from.
  const service = row.service_id
    ? { service_id: row.service_id, service_name: row.service_name, service_source: row.service_source ?? undefined }
    : {};
  if (redactedFields.length === 0) {
    const { phase_id: _phase, project_id: _project, service_id: _id, service_name: _name, service_source: _source, ...unrestricted } = row;
    return {
      ...unrestricted,
      ...service,
      description: row.description ?? '',
      name: row.name ?? '',
      additional_user_ids: row.additional_user_ids ?? [],
    };
  }

  const readable = projectReadableRecord('task', {
    task_id: work_item_id,
    phase_id,
    project_id,
    task_name: row.task_name,
    description: row.description,
    phase_name: row.phase_name,
    project_name: row.project_name,
    assigned_to: row.assigned_user_ids?.[0] ?? null,
    effective_service_id: row.service_id,
    service_source: row.service_source,
    service_name: row.service_name,
  } as Record<string, unknown>, redactedFields);
  if (!readable) return null;

  // The effective service may come from the phase or the project, so a rule on any level hides it.
  const serviceVisible = 'effective_service_id' in readable
    && !isProjectChildFieldRedacted(redactedFields, 'project_phases', 'service_id')
    && !isProjectFieldRedacted(redactedFields, 'service_id');
  const resources = projectTaskRelationRows(
    (row.additional_user_ids ?? []).map((additional_user_id) => ({ additional_user_id })),
    redactedFields,
    'task_resources',
  );

  return {
    work_item_id,
    type,
    ticket_number,
    title,
    description: (readable.description ?? '') as string,
    name: ('task_name' in readable ? readable.task_name : '') as string,
    ...('task_name' in readable ? { task_name: row.task_name } : {}),
    ...('phase_name' in readable ? { phase_name: row.phase_name } : {}),
    ...('project_name' in readable ? { project_name: row.project_name } : {}),
    assigned_user_ids: 'assigned_to' in readable ? row.assigned_user_ids : [],
    additional_user_ids: resources.flatMap((resource) => 'additional_user_id' in resource ? [resource.additional_user_id] : []),
    ...(serviceVisible ? service : {}),
  };
}

/** The task work item the caller may see, or null: the same answer as for a task that does not exist. */
export async function projectTaskWorkItem(
  trx: Knex | Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  row: ProjectTaskWorkItemRow,
) {
  const redactedFields = await decideProjectOpen(trx, tenant, user, row.project_id);
  if (redactedFields) {
    const item = projectedTaskWorkItem(row, redactedFields);
    return item ? { ...item, is_billable: true } : null;
  }

  const booked = await loadBookedProjectTaskDetails(trx, tenant, user.user_id, row.work_item_id);
  if (!booked) return null;
  const { task_id, ...details } = booked;
  return {
    ...details,
    work_item_id: task_id,
    type: 'project_task' as const,
    name: details.task_name ?? '',
    description: '',
    is_billable: true,
    basic_details_only: true as const,
  };
}
