import type { IClient, IProject } from '@alga-psa/types';
import { isClientQuickViewFieldHidden } from '@alga-psa/authorization/clientFieldRedaction';
import { isRecordFieldHidden } from '@alga-psa/authorization/recordProjection';
import { projectAuthorizedRecord } from './projectReadProjection';
import { CO_MANAGED_PROJECT_COLUMNS, coManagedHiddenColumns, coManagedProjectFamilyMask } from '@alga-psa/co-managed/projectFieldMask';

function isProjectClientHidden(fields: readonly string[], hiddenColumns: ReadonlySet<string>): boolean {
  return isRecordFieldHidden('project', 'client_name', fields)
    || hiddenColumns.has('client_name');
}

export function projectReadProjection(project: IProject, fields: readonly string[]): IProject | null {
  if (fields.length === 0) return project;
  const readable = projectAuthorizedRecord(project, { allowed: true, redactedFields: [...fields] });
  const mask = coManagedProjectFamilyMask(fields, 'project');
  if (!readable || mask.dropRow) return null;

  const hidden = coManagedHiddenColumns(fields, CO_MANAGED_PROJECT_COLUMNS);
  for (const column of hidden) {
    delete (readable as unknown as Record<string, unknown>)[column];
  }
  if (hidden.has('manager_name')) {
    delete (readable as IProject & { assigned_to_first_name?: string }).assigned_to_first_name;
    delete (readable as IProject & { assigned_to_last_name?: string }).assigned_to_last_name;
  }
  if (hidden.has('assigned_to_first_name') || hidden.has('assigned_to_last_name')) {
    delete readable.assigned_user;
  }
  if (mask.title) delete (readable as Partial<IProject>).project_name;
  if (mask.body) delete (readable as Partial<IProject>).description;
  if (isProjectClientHidden(fields, hidden)) {
    delete (readable as IProject & { clientName?: string }).clientName;
    delete (readable as Partial<IProject>).client_id;
    delete (readable as Partial<IProject>).client_name;
  }
  return readable;
}

export function projectRestrictedFields(keys: string[], fields: readonly string[]): string[] {
  if (fields.length === 0) return [];
  const hidden = coManagedHiddenColumns(fields, CO_MANAGED_PROJECT_COLUMNS);
  const mask = coManagedProjectFamilyMask(fields, 'project');
  if (isProjectClientHidden(fields, hidden)) hidden.add('client_id');
  if (mask.title) hidden.add('project_name');
  if (mask.body) hidden.add('description');
  return keys.filter((field) => hidden.has(field) || isRecordFieldHidden('project', field, fields));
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
