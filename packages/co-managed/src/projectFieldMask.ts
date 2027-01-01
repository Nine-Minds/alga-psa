import { PROJECT_TASK_STATUS_ALIASES } from '@alga-psa/types';
import { projectIdentityHidden, projectTaskIdentityHidden, recordReadFieldAliases } from '@alga-psa/authorization/recordProjection';
import { isCoManagedReadFieldHidden } from './sharedWorkRedaction';
import { coManagedConversationBodySources } from './conversationPolicy';
export { coManagedProjectTagsHidden } from '@alga-psa/types';
import {
  CO_MANAGED_ASSIGNEE_NAME_ALIASES,
  CO_MANAGED_ORGANIZATION_NAME_ALIASES,
  CO_MANAGED_PHASE_FIELD_SOURCE,
  CO_MANAGED_PROJECT_FIELD_SOURCE,
  CO_MANAGED_TASK_FIELD_SOURCE,
  coManagedTaskFieldAliases,
  isCoManagedResourceHidden,
} from './sharedWorkProjection';

const projectTitleAliases = recordReadFieldAliases('project', 'project_name');
// A task row carries its project's name too. Redacting that one column hides the name on a project row as well,
// but redacting the whole task resource hides task data only, so a project row answers to the name alone.
const FOREIGN_PROJECT_TITLE_ALIASES = projectTitleAliases.filter((alias) => alias.startsWith('project_tasks.'));
const OWN_PROJECT_TITLE_ALIASES = projectTitleAliases.filter((alias) => !FOREIGN_PROJECT_TITLE_ALIASES.includes(alias));

const taskCommentBodyAliases = [
  'comments', 'comment_content', ...coManagedConversationBodySources,
  ...['content', ...coManagedConversationBodySources].map((field) => `project_task_comments.${field}`),
];

export function projectTaskCommentBodyHidden(redactedFields: readonly string[]): boolean {
  return isCoManagedReadFieldHidden(redactedFields, taskCommentBodyAliases);
}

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
  const fields = isTask ? CO_MANAGED_TASK_FIELD_SOURCE : isPhase ? CO_MANAGED_PHASE_FIELD_SOURCE : CO_MANAGED_PROJECT_FIELD_SOURCE;
  const source = isTask ? 'project_tasks' : isPhase ? 'project_phases' : 'projects';
  const hidden = (names: readonly string[]) => isCoManagedReadFieldHidden(redactedFields, names);
  return {
    source,
    neutralTitle: isTask ? 'Project task' : isPhase ? 'Project phase' : 'Project',
    dropRow: (isTask ? projectTaskIdentityHidden(redactedFields) : projectIdentityHidden(redactedFields))
      || isCoManagedResourceHidden(redactedFields, fields.resource)
      || hidden(indexPlumbing ? [...fields.identifier, ...indexPlumbing, `${source}.updated_at`, `${source}.created_at`] : fields.identifier),
    title: kind === 'project'
      ? hidden(['title', ...OWN_PROJECT_TITLE_ALIASES]) || FOREIGN_PROJECT_TITLE_ALIASES.some((alias) => redactedFields.includes(alias))
      : hidden(['title', ...fields.title]),
    // A project row's second line is its own number — what the project indexer writes as the subtitle and
    // as the searchable identifier — so the project-number redaction decides it, by the same rule the
    // project list hides that column under. A phase or task row shows its project's name instead.
    subtitle: kind === 'project'
      ? hidden(['subtitle']) || coManagedColumnHidden(redactedFields, 'projects', 'project_number', CO_MANAGED_PROJECT_COLUMNS.project_number)
      : hidden(['subtitle', ...OWN_PROJECT_TITLE_ALIASES]) || FOREIGN_PROJECT_TITLE_ALIASES.some((alias) => redactedFields.includes(alias))
        || (isTask && hidden(FOREIGN_PROJECT_TITLE_ALIASES)),
    body: hidden(['body', ...fields.description]),
  };
}

/** True when a reader's redactions hide one plain column of a project-family table (`column`, `values.column`, `table.column`, plus any display-name aliases). */
export function coManagedColumnHidden(redactedFields: readonly string[], table: string, column: string,
  extraAliases: readonly string[] = []): boolean {
  return isCoManagedReadFieldHidden(redactedFields, [column, `values.${column}`, `${table}.${column}`, ...extraAliases]);
}

/** Extra display-name aliases per logical column, for columns that are derived or joined (the client name, the manager's name, a status name). */
export type CoManagedColumnSpec = Readonly<Record<string, readonly string[]>>;

export interface CoManagedFieldDependency {
  readonly sourceField: string;
  readonly dependentFields: readonly string[];
}

/** A source redaction also hides every display field that can be reconstructed from that source. */
export function coManagedRedactionsWithDependencies(
  redactedFields: readonly string[],
  table: string,
  dependencies: readonly CoManagedFieldDependency[],
  columns: CoManagedColumnSpec,
): string[] {
  const expanded = new Set(redactedFields);
  let changed = true;
  while (changed) {
    changed = false;
    for (const { sourceField, dependentFields } of dependencies) {
      if (!coManagedColumnHidden([...expanded], table, sourceField, columns[sourceField] ?? [])) continue;
      for (const field of dependentFields) {
        if (expanded.has(field)) continue;
        expanded.add(field);
        changed = true;
      }
    }
  }
  return [...expanded];
}

/** Joined project task values and the source fields from which they are derived. */
export const CO_MANAGED_TASK_FIELD_DEPENDENCIES: readonly CoManagedFieldDependency[] = [
  { sourceField: 'project_status_mapping_id', dependentFields: ['status_name', 'is_closed', 'status_color'] },
  { sourceField: 'priority_id', dependentFields: ['priority_name', 'priority_color'] },
  { sourceField: 'priority_name', dependentFields: ['priority_color'] },
];

/** The non-text `projects` columns (and their joined display values) a project list or candidate carries. */
export const CO_MANAGED_PROJECT_COLUMNS: CoManagedColumnSpec = {
  project_number: [], wbs_code: [], is_inactive: [], start_date: [], end_date: [], created_at: [], updated_at: [],
  budgeted_hours: [], client_portal_config: [], service_id: [], billing_profile_id: [],
  status: [],
  completion_timestamps: ['status'],
  status_name: recordReadFieldAliases('project', 'status_name'),
  is_closed: recordReadFieldAliases('project', 'is_closed'),
  client_id: [],
  client_name: [...recordReadFieldAliases('project', 'client_name'), ...CO_MANAGED_ORGANIZATION_NAME_ALIASES, 'clients.client_id'],
  contact_name_id: [],
  contact_name: recordReadFieldAliases('project', 'contact_name'),
  assigned_to: CO_MANAGED_ASSIGNEE_NAME_ALIASES,
  manager_name: [
    ...recordReadFieldAliases('project', 'assigned_user'),
    ...recordReadFieldAliases('project', 'assigned_to_first_name'),
    ...recordReadFieldAliases('project', 'assigned_to_last_name'),
    ...CO_MANAGED_ASSIGNEE_NAME_ALIASES, 'projects.assigned_user_name',
  ],
};

// Status metadata and task rows are two projections of the same mapping. A policy
// that hides either projection's sources also hides the other projection.
const statusMappingFields = ['project_id', 'phase_id', 'is_standard', 'display_order', 'is_visible'];
const statusDefinitionFields = [
  'name', 'board_id', 'status_type', 'item_type', 'is_default', 'order_number', 'created_by',
  'is_custom', 'created_at', 'updated_at', 'color', 'icon', 'portal_selectable', 'display_order',
];

const taskStatusAliases = [
  ...PROJECT_TASK_STATUS_ALIASES,
  ...statusMappingFields, ...statusDefinitionFields,
];

/** The non-text `project_tasks` columns (and their joined display values) a candidate carries. */
export const CO_MANAGED_TASK_COLUMNS: CoManagedColumnSpec = {
  due_date: [], updated_at: [], wbs_code: ['wbsCode', 'project_task.wbs_code', ...coManagedTaskFieldAliases('wbs_code')],
  project_status_mapping_id: taskStatusAliases,
  priority_id: ['priority', 'priorities', 'priority_name', 'priority_color', 'priorityColor', 'priorityId'],
  assigned_to: ['assignee', 'assignee_name', 'assigned_to_name', 'users', 'teams'],
  assigned_team_id: ['assignee', 'assigned_to_name', 'teams'],
  status_name: ['statusName', 'status'],
  is_closed: ['isClosed', 'closed'],
  status_color: ['statusColor', 'color'],
  priority_name: ['priorityName', 'priority'],
  priority_color: ['priorityColor', 'color'],
  assigned_to_name: [...CO_MANAGED_ASSIGNEE_NAME_ALIASES, 'assigned_to'],
};

export function projectStatusesHidden(redactedFields: readonly string[]): boolean {
  return coManagedColumnHidden(redactedFields, 'project_tasks', 'project_status_mapping_id', taskStatusAliases);
}

/** The logical columns of `spec` that the reader's redactions hide. */
export function coManagedHiddenColumns(redactedFields: readonly string[], table: string, spec: CoManagedColumnSpec): Set<string> {
  return new Set(Object.entries(spec)
    .filter(([column, aliases]) => coManagedColumnHidden(redactedFields, table, column, aliases))
    .map(([column]) => column));
}

/** Project fields whose values or lookup labels are withheld from the editor. */
export function projectHiddenEditFields(redactedFields: readonly string[]): Set<string> {
  const hidden = coManagedHiddenColumns(redactedFields, 'projects', CO_MANAGED_PROJECT_COLUMNS);
  const mask = coManagedProjectFamilyMask(redactedFields, 'project');
  if (mask.title) hidden.add('project_name');
  if (mask.body) hidden.add('description');
  if (hidden.has('client_name')) hidden.add('client_id');
  if (hidden.has('contact_name')) hidden.add('contact_name_id');
  if (hidden.has('manager_name')) hidden.add('assigned_to');
  if (hidden.has('status_name') || hidden.has('is_closed')) hidden.add('status');
  return hidden;
}
