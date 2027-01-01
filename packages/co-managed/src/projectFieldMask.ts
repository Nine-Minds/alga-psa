import type { Knex } from 'knex';
import { isCoManagedReadFieldHidden } from './sharedWorkRedaction';
import {
  CO_MANAGED_ASSIGNEE_NAME_ALIASES,
  CO_MANAGED_ORGANIZATION_NAME_ALIASES,
  CO_MANAGED_PHASE_FIELD_SOURCE,
  CO_MANAGED_PROJECT_FIELD_SOURCE,
  CO_MANAGED_PROJECT_NAME_ALIASES,
  CO_MANAGED_TASK_FIELD_SOURCE,
  isCoManagedResourceHidden,
  coManagedFieldAliases,
  projectCoManagedRow,
  coManagedTaskFieldAliases,
  type CoManagedFieldDescriptor,
} from './sharedWorkProjection';

export type CoManagedProjectFamilyKind = 'project' | 'project_phase' | 'project_task';

/**
 * What a reader's redactions do to one project-family row, decided from the field-source descriptors so
 * project search, queues, editors and smart search hide the same canonical value. `dropRow`: the whole
 * resource or an identifier is hidden, so the row cannot be shown at all. `title`/`subtitle`/`body`: that
 * text is hidden (a hidden title is shown as the neutral title). A caller whose row is addressed and ordered
 * by index plumbing (the search index's link, parent and timestamps) passes those aliases as `indexPlumbing`;
 * hiding any of them, or the source table's own timestamps, drops the row too.
 */
export function coManagedProjectFamilyMask(redactedFields: readonly string[], kind: CoManagedProjectFamilyKind,
  indexPlumbing?: readonly string[]) {
  const isTask = kind === 'project_task', isPhase = kind === 'project_phase';
  const source = isTask ? 'project_tasks' : isPhase ? 'project_phases' : 'projects';
  const resource = isTask ? CO_MANAGED_TASK_FIELD_SOURCE : isPhase ? CO_MANAGED_PHASE_FIELD_SOURCE : CO_MANAGED_PROJECT_FIELD_SOURCE;
  const columns = isTask ? CO_MANAGED_TASK_COLUMNS : isPhase ? CO_MANAGED_PHASE_COLUMNS : CO_MANAGED_PROJECT_COLUMNS;
  const title = columns[isTask ? 'task_name' : isPhase ? 'phase_name' : 'project_name'];
  const hidden = (names: readonly string[]) => isCoManagedReadFieldHidden(redactedFields, names);
  return {
    source,
    neutralTitle: isTask ? 'Project task' : isPhase ? 'Project phase' : 'Project',
    dropRow: isCoManagedResourceHidden(redactedFields, resource.resource)
      || Object.values(columns).some(descriptor => descriptor.required && hidden(coManagedFieldAliases(descriptor)))
      || (isTask && hidden(coManagedFieldAliases(CO_MANAGED_PROJECT_COLUMNS.project_id)))
      || Boolean(indexPlumbing && hidden([...indexPlumbing, `${source}.updated_at`, `${source}.created_at`])),
    title: hidden(['title', ...coManagedFieldAliases(title)]),
    // Project results show their number below the title. Phase and task results show the project name.
    subtitle: kind === 'project'
      ? hidden(['subtitle', ...coManagedFieldAliases(CO_MANAGED_PROJECT_COLUMNS.project_number)])
      : hidden(['subtitle', ...CO_MANAGED_PROJECT_NAME_ALIASES]),
    body: hidden(['body', ...coManagedFieldAliases(columns.description)]),
  };
}

export type CoManagedColumnSpec = Readonly<Record<string, CoManagedFieldDescriptor>>;

export function coManagedColumn(table: string, field: string, sources: readonly string[] = [],
  options: Pick<CoManagedFieldDescriptor, 'required' | 'dependsOn'> = {}): CoManagedFieldDescriptor {
  return { field, sources: [`${table}.${field}`, ...sources], ...options };
}

const physicalColumns = (table: string, fields: readonly string[]) =>
  Object.fromEntries(fields.map(field => [field, coManagedColumn(table, field)]));

const project = (field: string, sources?: readonly string[], options?: Pick<CoManagedFieldDescriptor, 'required' | 'dependsOn'>) =>
  coManagedColumn('projects', field, sources, options);
const projectStatus = project('status', ['status_id', 'statuses.status_id']);
const projectStatusName = project('status_name', ['statuses.name'], { dependsOn: [projectStatus] });
const projectManager = project('manager_name', [
  ...CO_MANAGED_ASSIGNEE_NAME_ALIASES, 'assigned_to', 'projects.assigned_to', 'assigned_to_first_name', 'assigned_to_last_name',
]);
export const CO_MANAGED_PROJECT_COLUMNS: CoManagedColumnSpec = {
  ...physicalColumns('projects', ['project_number', 'wbs_code', 'is_inactive', 'start_date', 'end_date', 'created_at', 'updated_at',
    'budgeted_hours', 'client_portal_config', 'service_id', 'billing_profile_id', 'client_id', 'contact_name_id']),
  tenant: project('tenant', [], { required: true }),
  project_id: project('project_id', CO_MANAGED_PROJECT_FIELD_SOURCE.identifier, { required: true }),
  project_name: project('project_name', CO_MANAGED_PROJECT_FIELD_SOURCE.title),
  description: project('description', CO_MANAGED_PROJECT_FIELD_SOURCE.description),
  status: projectStatus,
  status_name: projectStatusName,
  is_closed: project('is_closed', ['status_is_closed', 'statuses.is_closed'], { dependsOn: [projectStatusName] }),
  completion_timestamps: project('completion_timestamps', [], { dependsOn: [projectStatus] }),
  client_name: project('client_name', [...CO_MANAGED_ORGANIZATION_NAME_ALIASES, 'client_id', 'projects.client_id']),
  contact_name: project('contact_name', ['contact_name_id', 'projects.contact_name_id', 'contacts.full_name']),
  assigned_to: project('assigned_to', CO_MANAGED_ASSIGNEE_NAME_ALIASES),
  manager_name: projectManager,
  assigned_to_first_name: project('assigned_to_first_name', ['users.first_name'], { dependsOn: [projectManager] }),
  assigned_to_last_name: project('assigned_to_last_name', ['users.last_name'], { dependsOn: [projectManager] }),
};

const task = (field: string, sources: readonly string[] = [], options?: Pick<CoManagedFieldDescriptor, 'required' | 'dependsOn'>) =>
  coManagedColumn('project_tasks', field, [...coManagedTaskFieldAliases(field), ...sources], options);
const mappingId = coManagedColumn('project_tasks', 'project_status_mapping_id', [
  'tasks.project_status_mapping_id', 'project_status_mappings.project_status_mapping_id',
  'project_status_mappings.status_id', 'project_status_mappings.standard_status_id',
  'status', 'selectedStatus', 'status_id', 'statuses.status_id', 'standard_statuses.standard_status_id',
]);
const taskStatusName = task('status_name', ['statuses.name', 'standard_statuses.name', 'custom_name', 'project_status_mappings.custom_name'], { dependsOn: [mappingId] });
export const CO_MANAGED_TASK_COLUMNS: CoManagedColumnSpec = {
  task_id: task('task_id', ['taskId', 'values.taskId'], { required: true }),
  task_name: task('task_name'),
  description: task('description'),
  phase_id: task('phase_id', ['project_phases.phase_id']),
  project_status_mapping_id: mappingId,
  due_date: task('due_date'),
  created_at: task('created_at'),
  updated_at: task('updated_at'),
  wbs_code: task('wbs_code', ['project_phases.wbs_code', 'projects.wbs_code']),
  order_key: task('order_key'),
  status_name: taskStatusName,
  is_closed: task('is_closed', ['statuses.is_closed', 'standard_statuses.is_closed'], { dependsOn: [taskStatusName] }),
  priority_name: task('priority_name', ['priority_id', 'priority', 'project_tasks.priority_id', 'priorities.priority_name']),
  assigned_to_name: task('assigned_to_name', [...CO_MANAGED_ASSIGNEE_NAME_ALIASES, 'assigned_to', 'project_tasks.assigned_to']),
};

export const CO_MANAGED_PHASE_COLUMNS: CoManagedColumnSpec = {
  ...physicalColumns('project_phases', ['order_key']),
  wbs_code: coManagedColumn('project_phases', 'wbs_code', ['projects.wbs_code']),
  phase_id: coManagedColumn('project_phases', 'phase_id', CO_MANAGED_PHASE_FIELD_SOURCE.identifier, { required: true }),
  project_id: coManagedColumn('project_phases', 'project_id', CO_MANAGED_PROJECT_FIELD_SOURCE.identifier, { required: true }),
  phase_name: coManagedColumn('project_phases', 'phase_name', CO_MANAGED_PHASE_FIELD_SOURCE.title),
  description: coManagedColumn('project_phases', 'description', CO_MANAGED_PHASE_FIELD_SOURCE.description),
};

export const CO_MANAGED_STATUS_MAPPING_COLUMNS: CoManagedColumnSpec = {
  ...physicalColumns('project_status_mappings', ['display_order', 'is_visible']),
  custom_name: coManagedColumn('project_status_mappings', 'custom_name', ['status_name'], { dependsOn: [mappingId] }),
  project_status_mapping_id: { ...mappingId, required: true },
  phase_id: coManagedColumn('project_status_mappings', 'phase_id', [], {
    dependsOn: [CO_MANAGED_PHASE_COLUMNS.phase_id, CO_MANAGED_TASK_COLUMNS.phase_id],
  }),
  name: taskStatusName,
  is_closed: CO_MANAGED_TASK_COLUMNS.is_closed,
  color: coManagedColumn('project_status_mappings', 'color', ['statuses.color']),
  icon: coManagedColumn('project_status_mappings', 'icon', ['statuses.icon']),
};

// Match concrete mapping sources so a phase association redaction leaves project-wide statuses visible.
const taskStatusAliases = [
  ...coManagedFieldAliases(CO_MANAGED_STATUS_MAPPING_COLUMNS.name),
  ...coManagedTaskFieldAliases('project_status_mapping_id').filter(alias => alias.split('.').at(-1) !== 'project_status_mappings'),
];
export const coManagedTaskChangeAliases = (field: string) =>
  field === 'project_status_mapping_id' ? taskStatusAliases : coManagedTaskFieldAliases(field);

export function canExposeCoManagedPhaseStatusMappings(redactedFields: readonly string[]): boolean {
  return !coManagedProjectFamilyMask(redactedFields, 'project_phase').dropRow
    && !isCoManagedReadFieldHidden(redactedFields, coManagedFieldAliases(CO_MANAGED_STATUS_MAPPING_COLUMNS.phase_id));
}

/** The same descriptors drive SQL selection and in-memory response projection. */
export function coManagedHiddenColumns(redactedFields: readonly string[], spec: CoManagedColumnSpec): Set<string> {
  return new Set(Object.entries(spec)
    .filter(([, descriptor]) => isCoManagedReadFieldHidden(redactedFields, coManagedFieldAliases(descriptor)))
    .map(([column]) => column));
}

export function selectCoManagedColumn(conn: Knex, hidden: ReadonlySet<string>, column: string, type: string, expression: string): Knex.Raw {
  return hidden.has(column) ? conn.raw(`NULL::${type} as ??`, [column]) : conn.raw(`${expression} as ??`, [column]);
}

const PROJECT_COLLABORATION_FIELDS = { canCollaborate: coManagedColumn('co_management_project_scopes', 'can_collaborate') };

export function projectCoManagedProjectCollaboration(redactions: readonly string[], canCollaborate: boolean): boolean {
  return projectCoManagedRow(redactions, PROJECT_COLLABORATION_FIELDS, { canCollaborate })?.canCollaborate === true;
}
