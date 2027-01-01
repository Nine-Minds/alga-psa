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
export function isProjectReadFieldHidden(redactions: readonly string[], names: readonly string[]): boolean {
  return redactions.some((field) => {
    if (typeof field !== 'string') throw new TypeError('Project redactions must be strings.');
    if (field === '*' || field === 'fields') return true;
    const path = withoutFieldPrefixes(field);
    if (path === '*' || path === 'fields') return true;
    return names.some((name) => projectFieldPathsOverlap(path, name));
  });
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
