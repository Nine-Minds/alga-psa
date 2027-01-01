import { rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Knex } from 'knex';
import { createAmpTemporaryDirectory, openWritableDatabase, SqliteRecordOrder } from '@alga-psa/migration-sdk';
import { stagedRecordBatches } from './stagedRecordBatches';

/** Store only IDs/edges on disk, then retrieve at most one apply batch of
 * payloads. The graph is rebuilt on retry; the identity ledger still owns
 * exactly-once target creation. No pooled Postgres connection is pinned. */
export async function* orderedStagedBatches(
  query: Knex.QueryBuilder,
  columns: string[],
  size: number,
  cancelled: () => Promise<boolean>,
): AsyncGenerator<any[]> {
  const directory = createAmpTemporaryDirectory('package');
  let db: ReturnType<typeof openWritableDatabase> | undefined;
  try {
    db = openWritableDatabase(join(directory, 'order.sqlite'));
    const order = new SqliteRecordOrder(db);
    for await (const batch of stagedRecordBatches(query, 500)) {
      if (await cancelled()) return;
      order.append(batch.map(row => {
        const payload = typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload;
        return { id: row.package_record_id, parents: columns.map(column => payload[column]).filter(value => value != null).map(String) };
      }));
    }
    order.begin();
    for (;;) {
      if (await cancelled()) return;
      const ids = order.take(size);
      if (!ids.length) return;
      const rows: any[] = await query.clone().whereIn('package_record_id', ids).limit(size);
      const byId = new Map(rows.map(row => [row.package_record_id, row]));
      yield ids.map(id => byId.get(id));
    }
  } finally {
    db?.close();
    rmSync(directory, { recursive: true, force: true });
  }
}
