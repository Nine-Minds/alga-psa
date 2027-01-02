import type { Knex } from 'knex';

import { createTenantScopedIndexerQuery, tenantJoinIndexerTable } from '../tenantScopedIndexerQuery';
import type { EntityIndexer, SearchDoc } from '@alga-psa/types';
import { recordPath } from '@alga-psa/types';
import { loadExternalIdentifiers } from './identityLinks';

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

function toSearchDoc(tenant: string, row: ProjectSearchRow, externalIdentifier?: string): SearchDoc {
  // The number a tech or client quotes ("PROJECT0004"). Indexed as the identifier so
  // the exact-identifier branch of the search query pins it, and shown in the subtitle
  // so the hit is recognisable. A project without a number still indexes.
  const identifier = row.project_number?.trim() || undefined;

  return {
    tenant,
    objectType: 'project',
    objectId: row.project_id,
    title: row.project_name,
    subtitle: compactJoin([row.client_name, identifier, externalIdentifier]),
    body: row.description ?? undefined,
    // LEVERAGE: pattern record-links — URL comes from the shared recordPath resolver (@alga-psa/types), not an inline template.
    url: recordPath('project', row.project_id),
    metadata: identifier || externalIdentifier
      ? { ...(identifier ? { identifier } : {}), ...(externalIdentifier ? { externalIdentifier } : {}) }
      : undefined,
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
  sourceEvents: ['PROJECT_CREATED', 'PROJECT_UPDATED', 'PROJECT_STATUS_CHANGED', 'PROJECT_CLOSED', 'PROJECT_DELETED',
    'PROJECT_EXTERNAL_LINK_ADDED', 'PROJECT_EXTERNAL_LINK_UPDATED', 'PROJECT_EXTERNAL_LINK_REMOVED'],

  async loadOne(knex: Knex, tenant: string, id: string): Promise<SearchDoc | null> {
    const row = await baseProjectQuery(knex, tenant)
      .andWhere('p.project_id', id)
      .first();

    if (!row) return null;
    return toSearchDoc(tenant, row, (await loadExternalIdentifiers(knex, tenant, 'project', [id])).get(id));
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
    const identifiers = await loadExternalIdentifiers(knex, tenant, 'project', rows.map((row) => row.project_id));
    return rows.map((row) => toSearchDoc(tenant, row, identifiers.get(row.project_id)));
  },
};
