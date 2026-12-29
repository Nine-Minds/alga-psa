import { createRecordProjectionPolicy, isReadFieldHidden, isRecordFieldHidden, projectReadableRecord, PROJECT_CLIENT_IDENTITY_FIELDS } from '@alga-psa/authorization/recordProjection';
import { PROJECT_RECORD_SOURCE, PROJECT_TASK_RECORD_SOURCE } from '@alga-psa/authorization/recordProjectionDescriptors';
import { isProjectChecklistReadable } from '@alga-psa/authorization/projectChecklistProjection';
import type { IProject } from '@alga-psa/types';
import type { ProjectAuthorizationFields } from '@alga-psa/authorization/projectReadAuthorization';

export type ProjectReadDecision = {
  allowed: boolean;
  redactedFields: string[];
};

type ProjectRecord = Partial<IProject> & Record<string, unknown>;

export const PROJECT_SEARCH_INDEX_TYPES = ['project', 'project_phase', 'project_task', 'project_task_comment'] as const;
export type ProjectSearchIndexType = typeof PROJECT_SEARCH_INDEX_TYPES[number];

const PROJECT_FIELD_SOURCES: Record<string, string[]> = {
  client_name: ['client_id', 'client_name'],
  assigned_to_first_name: ['assigned_to', 'assigned_to_first_name', 'assigned_to_last_name', 'assigned_user'],
  assigned_to_last_name: ['assigned_to', 'assigned_to_first_name', 'assigned_to_last_name', 'assigned_user'],
  assigned_user: ['assigned_to', 'assigned_user', 'assigned_to_first_name', 'assigned_to_last_name'],
  contact_name: ['contact_name_id', 'contact_name'],
  status_name: ['status', 'status_name', 'is_closed'],
  is_closed: ['status', 'status_name', 'is_closed'],
};

const CLIENT_LINK_FIELDS = ['contact_name_id', 'contact_name', 'contact_full_name', 'contact_email', 'client_location_email'];
const PROJECT_READ_FIELD_GROUPS = [
  PROJECT_CLIENT_IDENTITY_FIELDS,
  ['description', 'project_description', 'projectDescription', 'p.description'],
  ['budgeted_hours', 'budgetedHours', 'p.budgeted_hours'],
];

function readAliases(fields: readonly string[]): string[] {
  return fields.flatMap(field => [field, `projects.${field}`, `project.${field}`, `values.${field}`]);
}

export function isProjectReadFieldHidden(redactedFields: readonly string[], field: string): boolean {
  const group = PROJECT_READ_FIELD_GROUPS.find(fields => fields.some(alias => alias === field));
  return isRecordFieldHidden('project', field, redactedFields)
    || (group !== undefined && isReadFieldHidden(redactedFields, readAliases(group)));
}

export function isProjectFieldRedacted(redactedFields: readonly string[], field: string): boolean {
  return redactedFields.some((redacted) =>
    redacted === '*' || redacted === 'projects.*' || redacted === 'project.*' ||
    redacted === field || redacted === `projects.${field}` || redacted === `project.${field}`
  );
}

export function isWholeProjectRedacted(redactedFields: readonly string[]): boolean {
  return redactedFields.some((field) => field === '*' || field === 'projects.*' || field === 'project.*');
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
  return redactedFields.some((redacted) =>
    redacted === '*' || redacted === `${resource}.*` || redacted === `${childResource}.*` ||
    candidates.some((candidate) => isProjectFieldRedacted([redacted], candidate)),
  );
}

export function assertProjectFieldsWritable(redactedFields: readonly string[], fields: readonly string[]): void {
  const hidden = fields.filter((field) => {
    const related = [field];
    for (const [derivedField, sources] of Object.entries(PROJECT_FIELD_SOURCES)) {
      if (sources.includes(field)) related.push(derivedField);
      if (derivedField === field) related.push(...sources);
    }
    return related.some((candidate) => isProjectFieldRedacted(redactedFields, candidate));
  });
  if (hidden.length > 0) {
    throw new Error(`Permission denied: Cannot update redacted project field${hidden.length === 1 ? '' : 's'}`);
  }
}

/**
 * Rejects any checklist write by a caller whose decisions hide the whole checklist, whatever fields it names.
 * Call only when a checklist is being written.
 */
export function assertProjectChecklistWritable(redactedFields: readonly string[]): void {
  if (!isProjectChecklistReadable(redactedFields)) {
    throw new Error('Permission denied: Cannot update redacted project fields');
  }
}

const PROJECT_TASK_RELATIONS = ['task_resources', 'project_task_dependencies', 'project_ticket_links', 'tag_mappings'] as const;
export type ProjectTaskRelation = typeof PROJECT_TASK_RELATIONS[number];

/** What each relation is called as a field of its task. */
const TASK_RELATION_FIELDS: Record<ProjectTaskRelation, string> = {
  task_resources: 'resources',
  project_task_dependencies: 'dependencies',
  project_ticket_links: 'ticket_links',
  tag_mappings: 'tags',
};

function isTaskFieldReadable(fields: readonly string[], field: string): boolean {
  return createRecordProjectionPolicy(fields, PROJECT_RECORD_SOURCE).readable(field, PROJECT_TASK_RECORD_SOURCE);
}

/** Whether one rule names the relation itself, as opposed to hiding it along with its whole task. */
export function isProjectTaskRelationNamed(rule: string, relation: ProjectTaskRelation): boolean {
  return isTaskFieldReadable([rule], 'task_id') && !isTaskFieldReadable([rule], TASK_RELATION_FIELDS[relation]);
}

/** Whether any row of a relation under a task may be seen at all. Reads and writes both ask this. */
export function isProjectTaskRelationReadable(
  redactedFields: readonly string[] | null | undefined,
  relation: ProjectTaskRelation,
): boolean {
  if (!redactedFields || redactedFields.length === 0) return true;
  const fields = [...redactedFields];
  // A hidden task identity hides everything under the task.
  if (!isTaskFieldReadable(fields, 'task_id')) return false;
  // The relation's name as a task field, spelled as `checklist_items` may be.
  if (!isTaskFieldReadable(fields, TASK_RELATION_FIELDS[relation])) return false;
  const singular = canonicalProjectChildResource(relation);
  const names = [relation, singular, `${relation}.*`, `${singular}.*`];
  if (names.some((name) => isProjectFieldRedacted(fields, name))) return false;
  // Tags are also matched as the task child field the write guard knows.
  return relation !== 'tag_mappings' || !isProjectChildFieldRedacted(fields, 'project_tasks', 'tags');
}

/**
 * Rejects writes to fields redacted on a project-owned child resource. A direct write to a task relation the caller
 * cannot read is refused whole. `cascade` marks rows that only follow a task being moved or deleted, where the named
 * fields alone decide.
 */
export function assertProjectChildFieldsWritable(
  redactedFields: readonly string[],
  resource: string,
  fields: readonly string[],
  { cascade = false }: { cascade?: boolean } = {},
): void {
  if (resource === 'task_checklist_items') assertProjectChecklistWritable(redactedFields);
  const relation = PROJECT_TASK_RELATIONS.find((name) => name === resource);
  if (relation && !cascade && !isProjectTaskRelationReadable(redactedFields, relation)) {
    throw new Error('Permission denied: Cannot update redacted project fields');
  }
  const childResource = canonicalProjectChildResource(resource);
  const hidden = fields.filter((field) => {
    if (resource === 'project_phases' || resource === 'project_tasks' || resource === 'task_checklist_items' || resource === 'project_ticket_links') {
      return isProjectChildFieldRedacted(redactedFields, resource, field);
    }
    const candidates = [field, `${resource}.${field}`, `${childResource}.${field}`];
    return redactedFields.some((redacted) =>
      redacted === '*' || redacted === `${resource}.*` || redacted === `${childResource}.*` ||
      candidates.some((candidate) => isProjectFieldRedacted([redacted], candidate)),
    );
  });
  if (hidden.length > 0) {
    throw new Error(`Permission denied: Cannot update redacted project field${hidden.length === 1 ? '' : 's'}`);
  }
}

/** Removes hidden source fields and any display values derived from those sources. */
export function projectRecord<T extends ProjectRecord>(record: T, redactedFields: readonly string[]): T {
  if (redactedFields.length === 0) return record;

  // A wildcard decision covers the complete record, including fields not yet
  // known to this projection (and every display value added by enrichment).
  if (isWholeProjectRedacted(redactedFields)) {
    return {} as T;
  }

  const projected: Record<string, unknown> = { ...record };
  for (const group of PROJECT_READ_FIELD_GROUPS) {
    const aliases = readAliases(group);
    if (isReadFieldHidden(redactedFields, aliases)) {
      for (const alias of aliases) delete projected[alias];
      if (group === PROJECT_CLIENT_IDENTITY_FIELDS) {
        for (const alias of readAliases(CLIENT_LINK_FIELDS)) delete projected[alias];
      }
    }
  }
  for (const field of redactedFields) {
    const source = field.replace(/^(projects|project)\./, '');
    delete projected[source];
    for (const [derivedField, sources] of Object.entries(PROJECT_FIELD_SOURCES)) {
      if (derivedField === source) {
        for (const relatedSource of sources) delete projected[relatedSource];
      }
      if (sources.includes(source)) delete projected[derivedField];
    }
  }

  for (const [derivedField, sources] of Object.entries(PROJECT_FIELD_SOURCES)) {
    if (sources.some((source) => isProjectFieldRedacted(redactedFields, source))) {
      delete projected[derivedField];
    }
  }

  return projected as T;
}

type ProjectAuthorizer<T extends object> = (
  record: T & ProjectAuthorizationFields,
) => Promise<ProjectReadDecision>;

export function projectAuthorizedRecord<T extends object>(record: T, decision: ProjectReadDecision): T | null {
  if (!decision.allowed) return null;
  const fields = decision.redactedFields;
  return projectReadableRecord('project', projectRecord(record as ProjectRecord, fields), fields) as T | null;
}

export async function authorizeAndProjectProjectRecords<T extends object>(
  records: T[],
  authorize: ProjectAuthorizer<T>,
): Promise<T[]> {
  const decisions = await Promise.all(records.map((record) => authorize(record as T & ProjectAuthorizationFields)));
  return records.flatMap((record, index) => {
    const projected = projectAuthorizedRecord(record, decisions[index]);
    return projected ? [projected] : [];
  });
}

/** Shared list/detail pipeline: project before enrichment and reapply each decision afterward. */
export async function authorizeProjectRecordsForDisplay<T extends object>(
  records: T[],
  authorize: ProjectAuthorizer<T>,
  enrich: (records: T[]) => Promise<T[]>,
): Promise<T[]> {
  const decisions = await Promise.all(records.map((record) => authorize(record as T & ProjectAuthorizationFields)));
  const authorized = records.flatMap((record, index) => {
    const decision = decisions[index];
    const projected = projectAuthorizedRecord(record, decision);
    return projected ? [{ record: projected, decision }] : [];
  });
  if (authorized.length === 0) return [];
  const enriched = await enrich(authorized.map(({ record }) => record));
  return enriched.flatMap((record, index) => {
    const projected = projectAuthorizedRecord(record, authorized[index].decision);
    return projected ? [projected] : [];
  });
}
