import type { Knex } from 'knex';

/** Keyset paging keeps staged payloads bounded in preflight and every apply pass.
 * Queries must be scoped to a single tenant, job and entity before calling. */
export async function* stagedRecordBatches(
  query: Knex.QueryBuilder,
  size = 500,
  column = 'package_record_id',
): AsyncGenerator<any[]> {
  let last: string | undefined;
  for (;;) {
    const page = query.clone().orderBy(column).limit(size);
    if (last !== undefined) page.where(column, '>', last);
    const rows = await page;
    if (!rows.length) return;
    yield rows;
    last = rows[rows.length - 1].package_record_id;
  }
}

/** A client's first billing profile has to be its default one: the database checks that after every record. */
export async function* defaultProfilesFirst(query: Knex.QueryBuilder, size: number): AsyncGenerator<any[]> {
  const isDefault = "coalesce(payload->>'default', '0') in ('1', 'true')";
  yield* stagedRecordBatches(query.clone().whereRaw(isDefault), size);
  yield* stagedRecordBatches(query.clone().whereRaw(`not ${isDefault}`), size);
}
