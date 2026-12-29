import { isProjectChildFieldRedacted, isProjectTaskRelationReadable, type ProjectTaskRelation } from './projectReadProjection';

interface RelationShape {
  /** Fields locating the row. A row whose identity is hidden is not returned. */
  readonly identifiers: readonly string[];
  /** Display values joined from a stored field, which go when that field goes. */
  readonly derived: Readonly<Record<string, string>>;
}

const RELATION_SHAPES: Record<ProjectTaskRelation, RelationShape> = {
  task_resources: {
    identifiers: ['assignment_id'],
    derived: { first_name: 'additional_user_id', last_name: 'additional_user_id' },
  },
  project_task_dependencies: {
    identifiers: ['dependency_id', 'predecessor_task_id', 'successor_task_id'],
    derived: {},
  },
  project_ticket_links: {
    identifiers: ['link_id'],
    derived: { ticket_number: 'ticket_id', title: 'ticket_id', status_name: 'ticket_id', is_closed: 'ticket_id' },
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
  const { identifiers, derived } = RELATION_SHAPES[relation];
  const hidden = (field: string) => isProjectChildFieldRedacted([...redactedFields], relation, field);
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
