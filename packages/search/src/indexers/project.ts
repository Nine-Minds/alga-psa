import type { Knex } from 'knex';

import { createTenantScopedIndexerQuery, tenantJoinIndexerTable } from '../tenantScopedIndexerQuery';
import type { EntityIndexer, SearchDoc } from '@alga-psa/types';
import { recordPath } from '@alga-psa/types';

interface ProjectSearchRow {
  project_id: string;
  project_number: string | null;
  project_name: string;
  description: string | null;
  client_id: string | null;
  client_name?: string | null;
  created_at?: Date | string | null;
  updated_at?: Date | string | null;
}

function compactJoin(values: Array<string | null | undefined>): string | undefined {
  const joined = values.map((value) => value?.trim()).filter(Boolean).join(' | ');
  return joined || undefined;
}

function toSourceUpdatedAt(row: ProjectSearchRow): Date {
  const value = row.updated_at ?? row.created_at;
  return value ? new Date(value) : new Date();
}

function toSearchDoc(tenant: string, row: ProjectSearchRow): SearchDoc {
  // The number a tech or client quotes ("PROJECT0004"). Indexed as the identifier so
  // the exact-identifier branch of the search query pins it, and shown in the subtitle
  // so the hit is recognisable. A project without a number still indexes.
  const identifier = row.project_number?.trim() || undefined;

  return {
    tenant,
    objectType: 'project',
    objectId: row.project_id,
    title: row.project_name,
    subtitle: compactJoin([row.client_name, identifier]),
    body: row.description ?? undefined,
    // LEVERAGE: pattern record-links — URL comes from the shared recordPath resolver (@alga-psa/types), not an inline template.
    url: recordPath('project', row.project_id),
    metadata: identifier ? { identifier } : undefined,
    acl: {
      requiredPermission: 'project:read',
      clientScopeId: row.client_id ?? undefined,
    },
    sourceUpdatedAt: toSourceUpdatedAt(row),
  };
}

function baseProjectQuery(knex: Knex, tenant: string) {
  const query = createTenantScopedIndexerQuery<ProjectSearchRow>(knex, 'projects as p', 'p', tenant);
  tenantJoinIndexerTable(knex, tenant, query, 'clients as c', 'c.client_id', 'p.client_id', { type: 'left' });

  return query
    .select(
      'p.project_id',
      'p.project_number',
      'p.project_name',
      'p.description',
      'p.client_id',
      'p.created_at',
      'p.updated_at',
      'c.client_name',
    );
}

export const projectIndexer: EntityIndexer = {
  objectType: 'project',
  sourceEvents: ['PROJECT_CREATED', 'PROJECT_UPDATED', 'PROJECT_STATUS_CHANGED', 'PROJECT_CLOSED', 'PROJECT_DELETED'],

  async loadOne(knex: Knex, tenant: string, id: string): Promise<SearchDoc | null> {
    const row = await baseProjectQuery(knex, tenant)
      .andWhere('p.project_id', id)
      .first();

    return row ? toSearchDoc(tenant, row) : null;
  },

  async loadBatch(
    knex: Knex,
    tenant: string,
    cursor: string | null | undefined,
    limit: number,
  ): Promise<SearchDoc[]> {
    const query = baseProjectQuery(knex, tenant)
      .orderBy('p.project_id', 'asc')
      .limit(limit);

    if (cursor) {
      query.andWhere('p.project_id', '>', cursor);
    }

    const rows = await query;
    return rows.map((row) => toSearchDoc(tenant, row));
  },
};
