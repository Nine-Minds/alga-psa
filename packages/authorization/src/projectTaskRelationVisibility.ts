/**
 * What a project decision hides of the rows that hang off a task: resources, dependencies, ticket links and tags.
 * It lives here so the project surfaces and the tag surfaces, which cannot depend on each other, ask one rule.
 */
import { createRecordProjectionPolicy, isReadFieldHidden, isRecordFieldHidden, isResourceHidden } from './recordProjection';
import { PROJECT_RECORD_SOURCE, PROJECT_TASK_RECORD_SOURCE } from './recordProjectionDescriptors';

export function isProjectFieldRedacted(redactedFields: readonly string[], field: string): boolean {
  return redactedFields.some((redacted) =>
    redacted === '*' || redacted === 'projects.*' || redacted === 'project.*' ||
    redacted === field || redacted === `projects.${field}` || redacted === `project.${field}`
  );
}

/** Canonical singular aliases shared by child reads and child writes. */
export function canonicalProjectChildResource(resource: string): string {
  const aliases: Record<string, string> = {
    statuses: 'status',
    standard_statuses: 'standard_status',
  };
  return aliases[resource] ?? (resource.endsWith('ies')
    ? `${resource.slice(0, -3)}y`
    : resource.endsWith('s')
      ? resource.slice(0, -1)
      : resource);
}

/** Applies the same field and wildcard aliases used by child-write checks to a read projection. */
export function isProjectChildFieldRedacted(
  redactedFields: readonly string[],
  resource: string,
  field: string,
): boolean {
  const childResource = canonicalProjectChildResource(resource);
  const candidates = [field, `${resource}.${field}`, `${childResource}.${field}`];
  return isResourceHidden(redactedFields, [resource, childResource])
    || isReadFieldHidden(redactedFields, [...candidates, ...candidates.map(candidate => `values.${candidate}`)])
    || redactedFields.some((redacted) =>
      candidates.some((candidate) => isProjectFieldRedacted([redacted], candidate)),
    );
}

export const PROJECT_TASK_RELATIONS = ['task_resources', 'project_task_dependencies', 'project_ticket_links', 'tag_mappings'] as const;
export type ProjectTaskRelation = typeof PROJECT_TASK_RELATIONS[number];

/** What each relation is called as a field of its task. */
const TASK_RELATION_FIELDS: Record<ProjectTaskRelation, string> = {
  task_resources: 'resources',
  project_task_dependencies: 'dependencies',
  project_ticket_links: 'ticket_links',
  tag_mappings: 'tags',
};

export function isProjectTaskFieldReadable(fields: readonly string[], field: string): boolean {
  return createRecordProjectionPolicy(fields, PROJECT_RECORD_SOURCE).readable(field, PROJECT_TASK_RECORD_SOURCE);
}

/** Whether one rule names the relation itself, as opposed to hiding it along with its whole task. */
export function isProjectTaskRelationNamed(rule: string, relation: ProjectTaskRelation): boolean {
  return isProjectTaskFieldReadable([rule], 'task_id') && !isProjectTaskFieldReadable([rule], TASK_RELATION_FIELDS[relation]);
}

/** Whether any row of a relation under a task may be seen at all. Reads and writes both ask this. */
export function isProjectTaskRelationReadable(
  redactedFields: readonly string[] | null | undefined,
  relation: ProjectTaskRelation,
): boolean {
  if (!redactedFields || redactedFields.length === 0) return true;
  const fields = [...redactedFields];
  // A hidden task identity hides everything under the task.
  if (!isProjectTaskFieldReadable(fields, 'task_id')) return false;
  // The relation's name as a task field, spelled as `checklist_items` may be.
  if (!isProjectTaskFieldReadable(fields, TASK_RELATION_FIELDS[relation])) return false;
  const singular = canonicalProjectChildResource(relation);
  const names = [relation, singular, `${relation}.*`, `${singular}.*`];
  if (names.some((name) => isProjectFieldRedacted(fields, name))) return false;
  // Tags are also matched as the task child field the write guard knows.
  return relation !== 'tag_mappings' || !isProjectChildFieldRedacted(fields, 'project_tasks', 'tags');
}

interface RelationShape {
  /** Fields locating the row. A row whose identity is hidden is not returned. */
  readonly identifiers: readonly string[];
  /** Display values joined from a stored field, which go when that field goes. */
  readonly derived: Readonly<Record<string, string>>;
  /** Columns that repeat a field of the task or its phase, which go when that field is hidden there. */
  readonly copies?: Readonly<Record<string, readonly ('task' | 'phase')[]>>;
}

const RELATION_SHAPES: Record<ProjectTaskRelation, RelationShape> = {
  task_resources: {
    identifiers: ['assignment_id'],
    derived: { first_name: 'additional_user_id', last_name: 'additional_user_id' },
    copies: { assigned_to: ['task'] },
  },
  project_task_dependencies: {
    identifiers: ['dependency_id', 'predecessor_task_id', 'successor_task_id'],
    derived: {},
  },
  project_ticket_links: {
    identifiers: ['link_id'],
    derived: { ticket_number: 'ticket_id', title: 'ticket_id', status_name: 'ticket_id', is_closed: 'ticket_id' },
    copies: { phase_id: ['task', 'phase'], project_id: ['task', 'phase'] },
  },
  tag_mappings: {
    identifiers: ['mapping_id', 'tag_id'],
    derived: {},
  },
};

/**
 * What a project decision lets a reader see of the rows that hang off a task: resources, dependencies, ticket
 * links and tags. The counterpart of `projectChecklistItems`. Field names are matched exactly as the child write
 * guard matches them, and the guard asks `isProjectTaskRelationReadable` of direct writes too, so reads and writes
 * agree on what a rule hides.
 */
export function projectTaskRelationRows<T extends object>(
  rows: readonly T[],
  redactedFields: readonly string[] | null | undefined,
  relation: ProjectTaskRelation,
): T[] {
  if (!redactedFields || redactedFields.length === 0) return rows as T[];
  if (!isProjectTaskRelationReadable(redactedFields, relation)) return [];
  const { identifiers, derived, copies = {} } = RELATION_SHAPES[relation];
  const hidden = (field: string) => isProjectChildFieldRedacted([...redactedFields], relation, field)
    || (Object.hasOwn(copies, field) && copies[field].some((kind) => isRecordFieldHidden(kind, field, redactedFields)));
  if (identifiers.some(hidden)) return [];
  return rows.map((row) => Object.fromEntries(
    Object.entries(row).filter(([field]) => !hidden(field) && !(Object.hasOwn(derived, field) && hidden(derived[field]))),
  ) as T);
}

/** For rows already grouped by their stored task ID, which the projection may remove from the rows themselves. */
export function projectTaskRelationByTask<T extends object>(
  byTask: Record<string, T[]>,
  redactedFields: readonly string[] | null | undefined,
  relation: ProjectTaskRelation,
): Record<string, T[]> {
  if (!redactedFields || redactedFields.length === 0) return byTask;
  return Object.fromEntries(Object.entries(byTask).flatMap(([taskId, rows]) => {
    const visible = projectTaskRelationRows(rows, redactedFields, relation);
    return visible.length > 0 ? [[taskId, visible]] : [];
  }));
}
