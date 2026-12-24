import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';

type DbConnection = Knex | Knex.Transaction;

// Plain (non-'use server') so both the project actions and the extracted list bodies share one
// definition of the tenant-scoped table entry point.
export function tenantScopedTable(
  conn: DbConnection,
  table: string,
  tenant: string,
): Knex.QueryBuilder {
  return tenantDb(conn, tenant).table(table);
}
