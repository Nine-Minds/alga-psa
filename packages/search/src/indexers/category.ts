import type { Knex } from 'knex';

import { createTenantScopedIndexerQuery } from '../tenantScopedIndexerQuery';
import type { EntityIndexer, SearchDoc } from '@alga-psa/types';

interface CategorySearchRow {
  category_id: string;
  category_name: string;
  board_id: string | null;
  standard_category_id?: string | null;
  created_at?: Date | string | null;
}

/**
 * R9/D10. Every ITIL board owns its own copy of each standard category, so keying the doc by
 * `category_id` would put one "Hardware" hit in global search per ITIL board, each linking to a
 * different board's copy and none distinguishable from the others. A standard category is keyed by
 * `standard_category_id` instead, exactly as a ticket status is keyed by name because statuses are
 * board-scoped (`./status.ts`): every board's copy upserts onto the one doc, so the standard
 * category is found once. The tenant's own categories keep their own id.
 *
 * The link goes to the representative row's `category_id`; the ticket list's category filter
 * matches a standard category on every board in scope (R9), so one id reaches all of them.
 */
export function categorySearchDoc(tenant: string, row: CategorySearchRow): SearchDoc {
  return {
    tenant,
    objectType: 'category',
    objectId: row.standard_category_id ?? row.category_id,
    title: row.category_name,
    url: `/msp/tickets?categoryId=${encodeURIComponent(row.category_id)}`,
    metadata: {
      ...(row.board_id ? { board_id: row.board_id } : {}),
      ...(row.standard_category_id ? { standard_category_id: row.standard_category_id, category_id: row.category_id } : {}),
    },
    acl: {
      requiredPermission: 'ticket:read',
    },
    sourceUpdatedAt: row.created_at ? new Date(row.created_at) : new Date(),
  };
}

const CATEGORY_COLUMNS = ['category_id', 'category_name', 'board_id', 'standard_category_id', 'created_at'] as const;

/**
 * The key a doc is stored under, as SQL: the standard category where there is one, the row's own id
 * otherwise. Both columns are uuid, so either kind of id can be matched against it.
 */
const DOC_KEY = 'COALESCE(standard_category_id, category_id)';

export const categoryIndexer: EntityIndexer = {
  objectType: 'category',
  sourceEvents: [
    'CATEGORY_CREATED',
    'CATEGORY_UPDATED',
    'CATEGORY_DELETED',
  ],

  // `id` is either a category_id (live event path) or an already-indexed object_id, which for a
  // standard category is its standard_category_id (reconcile delete-sweep). Either resolves to the
  // doc-keyed row, and the doc survives as long as any board still holds a copy of that standard
  // category. The representative is the lowest `(board_id, category_id)`, the same choice the
  // filter's R9 helper makes, so a hit's link and the filter's option agree.
  async loadOne(knex: Knex, tenant: string, id: string): Promise<SearchDoc | null> {
    const source = await createTenantScopedIndexerQuery<CategorySearchRow>(knex, 'categories', 'categories', tenant)
      .select(...CATEGORY_COLUMNS)
      .andWhere((builder) => {
        builder.where('category_id', id).orWhere('standard_category_id', id);
      })
      .orderBy('board_id', 'asc')
      .orderBy('category_id', 'asc')
      .first();
    if (!source) return null;
    // An event names a board's copy. Resolve it to the same representative as the crawl so
    // event order cannot change the label or link of the shared document.
    const row = source.standard_category_id
      ? await createTenantScopedIndexerQuery<CategorySearchRow>(knex, 'categories', 'categories', tenant)
        .select(...CATEGORY_COLUMNS)
        .andWhere('standard_category_id', source.standard_category_id)
        .orderBy('board_id', 'asc').orderBy('category_id', 'asc').first()
      : source;

    return row ? categorySearchDoc(tenant, row) : null;
  },

  async loadBatch(
    knex: Knex,
    tenant: string,
    cursor: string | null | undefined,
    limit: number,
  ): Promise<SearchDoc[]> {
    // One row per doc key, so a standard category is crawled once however many ITIL boards own a
    // copy. The page is keyed on the same expression as the doc, because every driver takes the
    // next cursor from the last doc's `objectId`.
    const query = createTenantScopedIndexerQuery<CategorySearchRow>(knex, 'categories', 'categories', tenant)
      .distinctOn('category_search_key')
      .select(knex.raw(`${DOC_KEY} as category_search_key`))
      .select(...CATEGORY_COLUMNS)
      .orderBy('category_search_key', 'asc')
      .orderBy('board_id', 'asc')
      .orderBy('category_id', 'asc')
      .limit(limit);

    if (cursor) {
      query.andWhereRaw(`${DOC_KEY} > ?`, [cursor]);
    }

    const rows = await query;
    return rows.map((row) => categorySearchDoc(tenant, row));
  },
};
