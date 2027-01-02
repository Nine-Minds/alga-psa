import type { Knex } from 'knex';

import { createTenantScopedIndexerQuery, tenantJoinIndexerTable } from '../tenantScopedIndexerQuery';
import type { EntityIndexer, SearchDoc } from '@alga-psa/types';
import { recordPath } from '@alga-psa/types';
import { loadExternalIdentifiers } from './identityLinks';

interface ProjectTaskSearchRow {
  task_id: string;
  phase_id: string;
  project_id: string;
  task_name: string;
  description: string | null;
  project_name: string | null;
  client_id: string | null;
  created_at?: Date | string | null;
  updated_at?: Date | string | null;
}

function toSourceUpdatedAt(row: ProjectTaskSearchRow): Date {
  const value = row.updated_at ?? row.created_at;
  return value ? new Date(value) : new Date();
}

function toSearchDoc(tenant: string, row: ProjectTaskSearchRow, externalIdentifier?: string): SearchDoc {
  return {
    tenant,
    objectType: 'project_task',
    objectId: row.task_id,
    parentType: 'project',
    parentId: row.project_id,
    title: row.task_name,
    subtitle: [row.project_name, externalIdentifier].filter(Boolean).join(' | ') || undefined,
    metadata: externalIdentifier ? { externalIdentifier } : undefined,
    body: row.description ?? undefined,
    // LEVERAGE: pattern record-links — URL comes from the shared recordPath resolver (@alga-psa/types), not an inline template.
    url: recordPath('project_task', row.task_id, { projectId: row.project_id }),
    acl: {
      requiredPermission: 'project:read',
      clientScopeId: row.client_id ?? undefined,
    },
    sourceUpdatedAt: toSourceUpdatedAt(row),
  };
}

function baseProjectTaskQuery(knex: Knex, tenant: string) {
  const query = createTenantScopedIndexerQuery<ProjectTaskSearchRow>(knex, 'project_tasks as pt', 'pt', tenant);
  tenantJoinIndexerTable(knex, tenant, query, 'project_phases as ph', 'ph.phase_id', 'pt.phase_id');
  tenantJoinIndexerTable(knex, tenant, query, 'projects as p', 'p.project_id', 'ph.project_id');

  return query
    .select(
      'pt.task_id',
      'pt.phase_id',
      'pt.task_name',
      'pt.description',
      'pt.created_at',
      'pt.updated_at',
      'ph.project_id',
      'p.project_name',
      'p.client_id',
    );
}

export const projectTaskIndexer: EntityIndexer = {
  objectType: 'project_task',
  sourceEvents: [
    'PROJECT_TASK_CREATED',
    'PROJECT_TASK_UPDATED',
    'PROJECT_TASK_DELETED',
    'PROJECT_TASK_ASSIGNED',
    'PROJECT_TASK_UNASSIGNED',
    'PROJECT_TASK_COMPLETED',
    'PROJECT_TASK_STATUS_CHANGED',
    'PROJECT_TASK_EXTERNAL_LINK_ADDED',
    'PROJECT_TASK_EXTERNAL_LINK_UPDATED',
    'PROJECT_TASK_EXTERNAL_LINK_REMOVED',
  ],

  async loadOne(knex: Knex, tenant: string, id: string): Promise<SearchDoc | null> {
    const row = await baseProjectTaskQuery(knex, tenant)
      .andWhere('pt.task_id', id)
      .first();

    if (!row) return null;
    return toSearchDoc(tenant, row, (await loadExternalIdentifiers(knex, tenant, 'project_task', [id])).get(id));
  },

  async loadBatch(
    knex: Knex,
    tenant: string,
    cursor: string | null | undefined,
    limit: number,
  ): Promise<SearchDoc[]> {
    const query = baseProjectTaskQuery(knex, tenant)
      .orderBy('pt.task_id', 'asc')
      .limit(limit);

    if (cursor) {
      query.andWhere('pt.task_id', '>', cursor);
    }

    const rows = await query;
    const identifiers = await loadExternalIdentifiers(knex, tenant, 'project_task', rows.map((row) => row.task_id));
    return rows.map((row) => toSearchDoc(tenant, row, identifiers.get(row.task_id)));
  },
};
