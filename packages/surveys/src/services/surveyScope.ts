import type { Knex } from 'knex';
import { tenantDb, type TenantDb } from '@alga-psa/db';

/**
 * Where a survey query gets its rows from.
 *
 * Historically the services took a raw connection and wrapped it in `tenantDb` themselves. They still
 * accept that, unchanged — but they also accept a pair of (connection, already-scoped handle), which is
 * what lets the CSAT reports narrow: the report actions pass a `clientScopedTenantDb` handle, so every
 * query the services start is limited to the clients the viewer may read. The raw connection is still
 * carried alongside because the services build `raw()` select fragments, which a scoped handle has no
 * business providing.
 */
export interface SurveyQueryContext {
  conn: Knex | Knex.Transaction;
  db: TenantDb;
}

export type SurveyQuerySource = Knex | Knex.Transaction | SurveyQueryContext;

function isContext(value: SurveyQuerySource): value is SurveyQueryContext {
  // A Knex instance is callable; the context is a plain object carrying both halves.
  return typeof value === 'object' && value !== null && 'conn' in value && 'db' in value;
}

/** The connection to build `raw()` fragments from. */
export function surveyConn(source: SurveyQuerySource): Knex | Knex.Transaction {
  return isContext(source) ? source.conn : source;
}

/** The handle every survey query starts from: the caller's scoped one, or a plain tenant handle. */
export function surveyDb(source: SurveyQuerySource, tenantId: string): TenantDb {
  return isContext(source) ? source.db : tenantDb(source, tenantId);
}
