export function projectFieldPathsOverlap(
  pattern: string,
  source: string,
  { includeAncestors = true }: { includeAncestors?: boolean } = {},
): boolean {
  const segments = pattern.split('.');
  const sourceSegments = source.split('.');
  // A wildcard spans zero or more whole path segments, including omitted
  // collection indexes such as tasks.*.due_date -> tasks.0.due_date.
  let next = Array<boolean>(sourceSegments.length + 1).fill(true);
  for (let i = segments.length - 1; i >= 0; i--) {
    const current = Array<boolean>(sourceSegments.length + 1).fill(false);
    for (let j = sourceSegments.length - 1; j >= 0; j--) {
      current[j] = segments[i] === '*'
        ? next[j] || current[j + 1]
        : segments[i] === sourceSegments[j] && ((includeAncestors && j + 1 === sourceSegments.length) || next[j + 1]);
    }
    next = current;
  }
  return next[0];
}

/**
 * `fields.values.x`, `values.x` and `fields.x` name the same source as `x`; strip every such prefix before
 * matching so every projection agrees on which field a redaction protects.
 */
function withoutFieldPrefixes(field: string): string {
  let path = field;
  while (path.startsWith('fields.') || path.startsWith('values.')) {
    path = path.slice(path.indexOf('.') + 1);
  }
  return path;
}

/** Shared field-path matching for project redaction consumers. */
export function isProjectReadFieldHidden(
  redactions: readonly string[],
  names: readonly string[],
  { includeAncestors = true }: { includeAncestors?: boolean } = {},
): boolean {
  return redactions.some((field) => {
    if (typeof field !== 'string') throw new TypeError('Project redactions must be strings.');
    if (field === '*' || field === 'fields') return true;
    const path = withoutFieldPrefixes(field);
    if (path === '*' || path === 'fields') return true;
    return names.some((name) => projectFieldPathsOverlap(path, name, { includeAncestors }));
  });
}

/**
 * The one alias table for project-family resources. Every spelling of a resource's namespace (storage table,
 * singular, and the response collection name) lives here, so a redaction such as `tasks.*.due_date`,
 * `task.due_date`, `values.due_date` or `fields.project_tasks.due_date` protects the same field on every reader.
 */
export const PROJECT_FAMILY_NAMESPACES: Readonly<Record<string, readonly string[]>> = {
  projects: ['projects', 'project'],
  project_phases: ['project_phases', 'project_phase', 'phases', 'phase'],
  project_tasks: ['project_tasks', 'project_task', 'tasks', 'task'],
  task_checklist_items: ['task_checklist_items', 'task_checklist_item', 'checklist_items', 'checklist_item', 'checklist'],
  task_resources: ['task_resources', 'task_resource', 'resources', 'resource'],
  project_ticket_links: ['project_ticket_links', 'project_ticket_link', 'ticket_links', 'ticket_link'],
  project_task_dependencies: ['project_task_dependencies', 'project_task_dependency', 'task_dependencies', 'task_dependency', 'dependencies', 'dependency'],
  project_status_mappings: ['project_status_mappings', 'project_status_mapping', 'status_mappings', 'status_mapping'],
  statuses: ['statuses', 'status'],
  standard_statuses: ['standard_statuses', 'standard_status'],
};

/** The names one field of a project-family resource answers to. */
export function projectFamilyFieldNames(resource: string, field: string): string[] {
  const namespaces = PROJECT_FAMILY_NAMESPACES[resource] ?? [resource];
  return [field, `values.${field}`, ...namespaces.flatMap((namespace) => [`${namespace}.${field}`, `${namespace}.values.${field}`])];
}

/** The names a whole project-family collection answers to (its table, singular and response spellings). */
export function projectFamilyCollectionNames(resource: string): string[] {
  return [...(PROJECT_FAMILY_NAMESPACES[resource] ?? [resource])];
}

/** True when the redactions hide one field of a project-family resource, under any spelling in the table. */
export function isProjectFamilyFieldHidden(
  redactions: readonly string[],
  resource: string,
  field: string,
  extraNames: readonly string[] = [],
): boolean {
  return isProjectReadFieldHidden(redactions, [...projectFamilyFieldNames(resource, field), ...extraNames]);
}

/**
 * True when the redactions hide a whole project-family collection (its table, singular or response spelling).
 * A redaction of one column inside the collection (`dependencies.notes`) withholds that column, not the collection.
 */
export function isProjectFamilyCollectionHidden(
  redactions: readonly string[],
  resource: string,
  extraNames: readonly string[] = [],
): boolean {
  return isProjectReadFieldHidden(redactions, [...projectFamilyCollectionNames(resource), ...extraNames], { includeAncestors: false });
}

/** Project tags are omitted when their collection or any displayed mapping field is hidden. */
export function coManagedProjectTagsHidden(redactedFields: readonly string[]): boolean {
  const fields = redactedFields.map((field) => field.trim().toLowerCase());
  return isProjectReadFieldHidden(fields, ['tags', 'values.tags', 'projects.tags', 'project.tags'])
    || ['tag_text', 'background_color', 'text_color'].some((field) =>
      isProjectReadFieldHidden(fields, [field, `values.${field}`, `project_tags.${field}`, `tags`, `tags.${field}`]));
}

/** Source and response spellings of a project task's effective status. */
export const PROJECT_TASK_STATUS_ALIASES = [
  'status', 'selectedStatus', 'status_id', 'status_name', 'statusName', 'custom_name', 'customName',
  'standard_status_id', 'project_status_mappings', 'statuses', 'standard_statuses', 'standard_status',
  'project_status_mapping_id', 'project_tasks.project_status_mapping_id', 'tasks.project_status_mapping_id',
  'mapping_id', 'statusMappingId', 'status_color', 'statusColor', 'is_closed', 'isClosed', 'closed',
  'project_tasks.status_name', 'project_tasks.status_color', 'project_tasks.is_closed',
] as const;

/** Task-tag visibility inherits project tag policy as well as the task collection policy. */
export function projectTaskTagsHidden(redactedFields: readonly string[]): boolean {
  return coManagedProjectTagsHidden(redactedFields)
    || isProjectReadFieldHidden(redactedFields, ['project_tasks.tags', 'tasks.tags']);
}
