/**
 * D10/R9 for global search — `ee/plans/2026-11-21-itil-remediation`.
 *
 * Every ITIL board owns its own copy of each standard category, so a doc keyed by `category_id`
 * would put one indistinguishable "Hardware" hit in global search per ITIL board. These tests drive
 * the indexer: the doc a row produces, and the query the crawl asks the database for.
 */

import knexLib from 'knex';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@alga-psa/db', () => ({
  tenantDb: (conn: unknown, tenant: string) => ({
    table: (expression: string) => (conn as any)(expression).where('categories.tenant', tenant),
  }),
}));

const { categoryIndexer, categorySearchDoc } = await import('./category');

const TENANT = 'tenant-1';
const STANDARD_HARDWARE = 'std-hardware';

const row = (extra: Record<string, unknown>) => ({
  category_id: 'c-1',
  category_name: 'Hardware',
  board_id: null,
  created_at: new Date('2026-01-01T00:00:00Z'),
  ...extra,
});

describe('a standard category is one entry in global search, whichever board owns the copy', () => {
  it('both ITIL boards’ copies of Hardware produce the same doc', () => {
    const first = categorySearchDoc(
      TENANT,
      row({ category_id: 'c-board-a', board_id: 'board-a', standard_category_id: STANDARD_HARDWARE })
    );
    const second = categorySearchDoc(
      TENANT,
      row({ category_id: 'c-board-b', board_id: 'board-b', standard_category_id: STANDARD_HARDWARE })
    );

    // One doc id => one hit, because the index is unique on (tenant, object_type, object_id).
    expect(first.objectId).toBe(STANDARD_HARDWARE);
    expect(second.objectId).toBe(first.objectId);
    expect(second.title).toBe(first.title);
    // Each still links to its own row, and says which board it came from.
    expect(first.url).toBe('/msp/tickets?categoryId=c-board-a');
    expect(second.url).toBe('/msp/tickets?categoryId=c-board-b');
    expect(first.metadata).toMatchObject({ board_id: 'board-a', standard_category_id: STANDARD_HARDWARE });
  });

  it('a board’s own category keeps its own id', () => {
    const doc = categorySearchDoc(
      TENANT,
      row({ category_id: 'c-own', category_name: 'Coffee machine', board_id: 'board-a', standard_category_id: null })
    );

    expect(doc.objectId).toBe('c-own');
    expect(doc.metadata).toEqual({ board_id: 'board-a' });
  });
});

/** A connectionless pg builder: the SQL is real, and `then` hands back the rows we stage. */
function stagedQuery(rows: Array<Record<string, unknown>>) {
  const knex = knexLib({ client: 'pg' });
  const seen: { sql?: string; bindings?: readonly unknown[] } = {};
  const conn = ((expression: string) => {
    const builder = knex(expression);
    (builder as unknown as { then: unknown }).then = (resolve: (value: unknown) => unknown) => {
      const compiled = builder.toSQL();
      seen.sql = compiled.sql;
      seen.bindings = compiled.bindings as readonly unknown[];
      return Promise.resolve(resolve(compiled.method === 'first' ? rows[0] : rows));
    };
    return builder;
  }) as unknown as Parameters<typeof categoryIndexer.loadBatch>[0];
  (conn as unknown as { raw: unknown }).raw = knex.raw.bind(knex);
  return { conn, seen };
}

describe('the crawl asks the database for one row per standard category', () => {
  it('loadBatch de-duplicates on the doc key and pages on the same expression', async () => {
    const { conn, seen } = stagedQuery([
      { category_id: 'c-board-a', category_name: 'Hardware', board_id: 'board-a', standard_category_id: STANDARD_HARDWARE },
      { category_id: 'c-own', category_name: 'Coffee machine', board_id: 'board-a', standard_category_id: null },
    ]);

    const docs = await categoryIndexer.loadBatch(conn, TENANT, 'std-earlier', 500);

    expect(seen.sql).toContain('distinct on ("category_search_key")');
    expect(seen.sql).toContain('COALESCE(standard_category_id, category_id) as category_search_key');
    // The page key is the doc key, because every driver takes the next cursor from the last
    // doc's objectId (server/src/scripts/search-backfill.ts, searchReconcileHandler).
    expect(seen.sql).toContain('COALESCE(standard_category_id, category_id) > ?');
    expect(seen.bindings).toContain('std-earlier');
    expect(seen.bindings).toContain(TENANT);
    expect(seen.sql).toContain('\"categories\".\"tenant\" = ?');
    // A deterministic representative, matching the filter helper's `(board_id, category_id)`.
    expect(seen.sql).toMatch(/order by "category_search_key" asc, "board_id" asc, "category_id" asc/);

    expect(docs.map((doc) => doc.objectId)).toEqual([STANDARD_HARDWARE, 'c-own']);
  });

  it('a live event resolves the same standard document as the crawl', async () => {
    const { conn, seen } = stagedQuery([
      row({ category_id: 'c-board-a', board_id: 'board-a', standard_category_id: STANDARD_HARDWARE }),
    ]);
    const doc = await categoryIndexer.loadOne(conn, TENANT, 'c-board-b');
    expect(doc?.objectId).toBe(STANDARD_HARDWARE);
    expect(doc?.url).toBe('/msp/tickets?categoryId=c-board-a');
    expect(seen.bindings).toEqual([TENANT, STANDARD_HARDWARE, 1]);
  });

  it('loadOne resolves an indexed standard id as well as a row id', async () => {
    const { conn, seen } = stagedQuery([]);

    await categoryIndexer.loadOne(conn, TENANT, STANDARD_HARDWARE);

    // The delete-sweep hands back the indexed object_id, which for a standard category is the
    // standard id; the doc must survive while any board still holds a copy.
    expect(seen.sql).toContain('"category_id" = ?');
    expect(seen.sql).toContain('"standard_category_id" = ?');
    expect(seen.bindings).toEqual([TENANT, STANDARD_HARDWARE, STANDARD_HARDWARE, 1]);
  });
});
