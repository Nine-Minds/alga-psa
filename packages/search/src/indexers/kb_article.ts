import type { Knex } from 'knex';

import { createTenantScopedIndexerQuery, tenantJoinIndexerTable } from '../tenantScopedIndexerQuery';
import { flattenBlockNote, truncateForIndex } from '../normalize';
import type { EntityIndexer, SearchDoc } from '@alga-psa/types';

interface KbArticleSearchRow {
  article_id: string;
  document_id: string;
  document_name: string;
  audience?: string | null;
  client_scope?: string | null;
  /** Clients a restricted article is visible to, aggregated by the query. */
  restricted_client_ids?: string[] | null;
  content: string | null;
  updated_at?: Date | string | null;
  created_at?: Date | string | null;
  document_updated_at?: Date | string | null;
}

function toSourceUpdatedAt(row: KbArticleSearchRow): Date {
  const value = row.updated_at ?? row.document_updated_at ?? row.created_at;
  return value ? new Date(value) : new Date();
}

function toSearchDoc(tenant: string, row: KbArticleSearchRow): SearchDoc {
  const body = row.content ? truncateForIndex(flattenBlockNote(row.content)) : undefined;

  return {
    tenant,
    objectType: 'kb_article',
    objectId: row.article_id,
    parentType: 'document',
    parentId: row.document_id,
    title: row.document_name,
    body,
    url: `/msp/knowledge-base/${row.article_id}`,
    // The audience rides with the row so a reader the kernel narrows to external audiences is answered in the index
    // query itself (see `kbAudienceIndexSql`). A row without one is hidden from such a reader. The client
    // restriction rides with it for the same reason (`kbClientScopeIndexSql`); a restricted row with no client
    // list is hidden from every narrowed reader, which is the fail-closed answer.
    metadata: {
      ...(row.audience ? { audience: row.audience } : {}),
      ...(row.client_scope ? { client_scope: row.client_scope } : {}),
      ...(row.client_scope === 'restricted'
        ? { restricted_client_ids: (row.restricted_client_ids ?? []).filter(Boolean) }
        : {}),
    },
    acl: {
      requiredPermission: 'kb:read',
    },
    sourceUpdatedAt: toSourceUpdatedAt(row),
  };
}

function baseKbArticleQuery(knex: Knex, tenant: string) {
  const query = createTenantScopedIndexerQuery<KbArticleSearchRow>(knex, 'kb_articles as ka', 'ka', tenant);
  tenantJoinIndexerTable(knex, tenant, query, 'documents as d', 'd.document_id', 'ka.document_id');

  return query
    .select(
      'ka.article_id',
      'ka.document_id',
      'ka.audience',
      'ka.client_scope',
      'ka.created_at',
      'ka.updated_at',
      'd.document_name',
      'd.content',
      'd.updated_at as document_updated_at',
      // Correlated so the restriction travels with the row without a group-by over the body.
      knex.raw(
        `(select coalesce(array_agg(kac.client_id::text), '{}'::text[])
            from kb_article_clients kac
           where kac.tenant = ka.tenant and kac.article_id = ka.article_id) as restricted_client_ids`,
      ),
    );
}

export const kbArticleIndexer: EntityIndexer = {
  objectType: 'kb_article',
  sourceEvents: ['KB_ARTICLE_CREATED', 'KB_ARTICLE_UPDATED', 'KB_ARTICLE_DELETED'],

  async loadOne(knex: Knex, tenant: string, id: string): Promise<SearchDoc | null> {
    const row = await baseKbArticleQuery(knex, tenant)
      .andWhere('ka.article_id', id)
      .first();

    return row ? toSearchDoc(tenant, row) : null;
  },

  async loadBatch(
    knex: Knex,
    tenant: string,
    cursor: string | null | undefined,
    limit: number,
  ): Promise<SearchDoc[]> {
    const query = baseKbArticleQuery(knex, tenant)
      .orderBy('ka.article_id', 'asc')
      .limit(limit);

    if (cursor) {
      query.andWhere('ka.article_id', '>', cursor);
    }

    const rows = await query;
    return rows.map((row) => toSearchDoc(tenant, row));
  },
};
