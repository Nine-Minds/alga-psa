import type { Knex } from 'knex';
import { isReadFieldHidden, isRecordFieldHidden, projectReadableRecord, PROJECT_CLIENT_IDENTITY_FIELDS } from '@alga-psa/authorization/recordProjection';
import type { ProjectAuthorizationFields } from '@alga-psa/authorization/projectReadAuthorization';
import type { IProject, IUserWithRoles } from '@alga-psa/types';
import { projectIdentityHidden } from '@alga-psa/authorization/recordProjection';
import { projectHiddenEditFields } from '@alga-psa/co-managed/projectFieldMask';
import ProjectModel from '../models/project';
import { authorizeProjectsByIds } from '@alga-psa/authorization/projectReadAuthorization';

/**
 * The one loader for project rows that leave a read surface. It decides each project from its identity columns only,
 * groups the allowed ids by redaction set, and loads each group through `ProjectModel.getMaskedByIds`, which NULLs
 * every hidden column in the SELECT from a fail-closed column allow-list. Denied projects are omitted, as is a project
 * whose identity the redactions hide. A caller's own redaction hint is unioned with the kernel's, so it can only hide
 * more. Results keep the order of `projectIds`, each with the redaction set that applied to it.
 */
export async function loadAuthorizedProjectProjections(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  projectIds: string[],
  callerRedactions: Record<string, string[]> = {}
): Promise<Array<{ project: IProject; redactedFields: string[] }>> {
  const ids = Array.from(new Set(projectIds.filter((id) => typeof id === 'string' && id.length > 0)));
  if (ids.length === 0) return [];

  const decisions = await authorizeProjectsByIds(trx, tenant, user, ids);
  const groups = new Map<string, { redactedFields: string[]; ids: string[] }>();
  for (const { project, redactedFields, allowed } of decisions) {
    if (!allowed || !project.project_id) continue;
    const id = project.project_id!;
    const fields = Array.from(new Set([...redactedFields, ...(callerRedactions[id] ?? [])])).sort();
    if (projectIdentityHidden(fields)) continue;
    const key = JSON.stringify(fields);
    const group = groups.get(key) ?? { redactedFields: fields, ids: [] };
    group.ids.push(id);
    groups.set(key, group);
  }

  const byId = new Map<string, { project: IProject; redactedFields: string[] }>();
  for (const { ids: groupIds, redactedFields } of groups.values()) {
    const projects = redactedFields.length
      ? await ProjectModel.getMaskedByIds(trx, tenant, groupIds, redactedFields)
      : await ProjectModel.getByIds(trx, tenant, groupIds);
    const hiddenEditFields = redactedFields.length ? [...projectHiddenEditFields(redactedFields)] : [];
    for (const project of projects) {
      byId.set(project.project_id, {
        project: hiddenEditFields.length ? { ...project, hiddenEditFields } : project,
        redactedFields,
      });
    }
  }
  return ids.flatMap((id) => byId.get(id) ?? []);
}

export type ProjectReadDecision = {
  allowed: boolean;
  redactedFields: string[];
};

type ProjectRecord = Partial<IProject> & Record<string, unknown>;

export const PROJECT_SEARCH_INDEX_TYPES = ['project', 'project_phase', 'project_task', 'project_task_comment'] as const;
export type ProjectSearchIndexType = typeof PROJECT_SEARCH_INDEX_TYPES[number];

/** Canonical sources for indexed project text, used to rebuild fields before matching. */
const PROJECT_INDEX_FIELD_SOURCES = {
  project: { title: ['projects.project_name'], subtitle: [], body: ['projects.description'] },
  project_phase: { title: ['project_phases.phase_name'], subtitle: ['projects.project_name'], body: ['project_phases.description'] },
  project_task: { title: ['project_tasks.task_name'], subtitle: ['projects.project_name'], body: ['project_tasks.description'] },
  project_task_comment: { title: ['project_tasks.task_name'], subtitle: ['projects.project_name'], body: ['project_task_comments.body'] },
} as const;
export const PROJECT_SEARCH_INDEX_FIELD_SOURCES: Record<ProjectSearchIndexType, Record<string, readonly string[]>> = {
  project: PROJECT_INDEX_FIELD_SOURCES.project,
  project_phase: PROJECT_INDEX_FIELD_SOURCES.project_phase,
  project_task: PROJECT_INDEX_FIELD_SOURCES.project_task,
  project_task_comment: PROJECT_INDEX_FIELD_SOURCES.project_task_comment,
};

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

/** Rejects writes to fields redacted on a project-owned child resource. */
export function assertProjectChildFieldsWritable(
  redactedFields: readonly string[],
  resource: string,
  fields: readonly string[],
): void {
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
