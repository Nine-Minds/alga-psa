import type { IClient, IProject } from '@alga-psa/types';
import { isClientQuickViewFieldHidden } from '@alga-psa/authorization/clientFieldRedaction';
import { isRecordFieldHidden, projectReadableRecord } from '@alga-psa/authorization/recordProjection';
import { CO_MANAGED_PROJECT_COLUMNS, coManagedHiddenColumns, coManagedProjectFamilyMask } from '@alga-psa/co-managed/projectFieldMask';

function isProjectClientHidden(fields: readonly string[], hiddenColumns: ReadonlySet<string>): boolean {
  return isRecordFieldHidden('project', 'client_name', fields)
    || hiddenColumns.has('client_name');
}

export function projectReadProjection(project: IProject, fields: readonly string[]): IProject | null {
  if (fields.length === 0) return project;
  const readable = projectReadableRecord('project', project, fields);
  const mask = coManagedProjectFamilyMask(fields, 'project');
  if (!readable || mask.dropRow) return null;

  // Preserve the list's neutral display values while applying every shared rule to the loaded row.
  const hidden = coManagedHiddenColumns(fields, 'projects', CO_MANAGED_PROJECT_COLUMNS);
  for (const column of hidden) {
    if (column !== 'manager_name' && Object.hasOwn(project, column)) {
      Object.assign(readable, { [column]: null });
    }
  }
  if (hidden.has('manager_name')) {
    delete readable.assigned_user;
    Object.assign(readable, { assigned_to_first_name: null, assigned_to_last_name: null });
  }
  if (mask.title || isRecordFieldHidden('project', 'project_name', fields)) readable.project_name = mask.neutralTitle;
  if (mask.body || isRecordFieldHidden('project', 'description', fields)) readable.description = null;
  if (isProjectClientHidden(fields, hidden)) {
    delete (readable as IProject & { clientName?: string }).clientName;
    Object.assign(readable, { client_id: null, client_name: null });
  }
  return readable;
}

export function projectWritableFields(patch: Partial<IProject>, fields: readonly string[]): Partial<IProject> {
  if (fields.length === 0) return patch;
  const hidden = coManagedHiddenColumns(fields, 'projects', CO_MANAGED_PROJECT_COLUMNS);
  const mask = coManagedProjectFamilyMask(fields, 'project');
  if (isProjectClientHidden(fields, hidden)) hidden.add('client_id');
  if (mask.title) hidden.add('project_name');
  if (mask.body) hidden.add('description');
  return Object.fromEntries(Object.entries(patch).filter(([field]) =>
    !hidden.has(field) && !isRecordFieldHidden('project', field, fields)
  ));
}

export interface ProjectRowDecision<T> {
  project: T;
  allowed: boolean;
  redactedFields: string[];
}

export function projectPickerProjection<T extends { client_id: string; client_name: string; client_type: IClient['client_type']; is_inactive: boolean }>(
  rows: T[],
  decisions: Array<{ allowed: boolean; redactedFields: string[] }>,
): Array<{ client_id: string; client_name: string | null; client_type: IClient['client_type']; is_inactive: boolean | null }> {
  return rows.flatMap((client, index) => {
    const decision = decisions[index];
    if (!decision?.allowed) return [];
    const redactions = decision.redactedFields;
    if (isClientQuickViewFieldHidden(redactions, 'client_id')) return [];
    return [{
      client_id: client.client_id,
      client_name: isClientQuickViewFieldHidden(redactions, 'client_name') ? null : client.client_name,
      client_type: isClientQuickViewFieldHidden(redactions, 'client_type') ? null : client.client_type,
      is_inactive: isClientQuickViewFieldHidden(redactions, 'is_inactive') ? null : client.is_inactive,
    }];
  });
}

/** Group identity decisions by effective mask, fetch safe projections, and restore the identity query's order. */
export async function loadProjectRowsByDecision<T extends { project_id: string }>(input: {
  identities: T[];
  decisions: ProjectRowDecision<T>[];
  callerRedactions?: Record<string, string[]>;
  loadUnmasked: (ids: string[]) => Promise<IProject[]>;
  loadMasked: (ids: string[], fields: string[]) => Promise<IProject[]>;
}): Promise<IProject[]> {
  const groups = new Map<string, { fields: string[]; ids: string[] }>();
  for (const { project, allowed, redactedFields } of input.decisions) {
    if (!allowed) continue;
    const fields = Array.from(new Set([...redactedFields, ...(input.callerRedactions?.[project.project_id] ?? [])])).sort();
    const key = JSON.stringify(fields);
    const group = groups.get(key) ?? { fields, ids: [] };
    group.ids.push(project.project_id);
    groups.set(key, group);
  }
  const fetched: IProject[] = [];
  for (const group of groups.values()) {
    const rows = group.fields.length === 0
      ? await input.loadUnmasked(group.ids)
      : await input.loadMasked(group.ids, group.fields);
    for (const row of rows) {
      const readable = projectReadProjection(row, group.fields);
      if (readable) fetched.push(readable);
    }
  }
  const byId = new Map(fetched.map((project) => [project.project_id, project] as const));
  return input.identities.flatMap((identity) => {
    const row = byId.get(identity.project_id);
    return row ? [row] : [];
  });
}
