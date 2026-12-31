import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';

/**
 * `projects.completion_timestamps` holds every moment a project moved from an open to a closed status.
 * The table is Citus-distributed and carries no trigger for it, so every path that inserts a project
 * or writes `projects.status` builds its values through these helpers, in the same transaction.
 * Callers can never set the column themselves: any supplied value is dropped.
 */
type Row = Record<string, unknown>;

function withoutCompletions(data: Row): Row {
  const { completion_timestamps: _ignored, ...rest } = data;
  return rest;
}

async function isClosedStatus(trx: Knex | Knex.Transaction, tenant: string, statusId: unknown): Promise<boolean> {
  if (typeof statusId !== 'string' || !statusId) return false;
  const row = await tenantDb(trx, tenant).table('statuses').where('status_id', statusId).first('is_closed');
  return Boolean(row?.is_closed);
}

/** Values for a new project row. A new or copied project starts empty; one created closed records `at`. */
export async function projectInsertWithCompletion(
  trx: Knex | Knex.Transaction,
  tenant: string,
  data: Row,
  at: Date = new Date()
): Promise<Record<string, any>> {
  const rest = withoutCompletions(data);
  const closed = await isClosedStatus(trx, tenant, rest.status);
  return { ...rest, completion_timestamps: closed ? [at.toISOString()] : [] };
}

/**
 * Values for an update of one project. When the update writes `status`, the project row is locked and a
 * completion is appended only on an open-to-closed change, so concurrent writers serialize on the row.
 */
export async function projectUpdateWithCompletion(
  trx: Knex.Transaction,
  tenant: string,
  projectId: string,
  data: Row,
  at: Date = new Date()
): Promise<Record<string, any>> {
  const rest = withoutCompletions(data);
  if (rest.status === undefined) return rest;
  if (!trx.isTransaction) throw new Error('A project status change must run in a transaction');
  const current = await tenantDb(trx, tenant).table('projects')
    .where('project_id', projectId).forUpdate().first('status');
  if (!current || current.status === rest.status) return rest;
  if (await isClosedStatus(trx, tenant, current.status) || !(await isClosedStatus(trx, tenant, rest.status))) return rest;
  // Bound, not now(): Citus rejects non-IMMUTABLE functions in some distributed UPDATE forms.
  return { ...rest, completion_timestamps: trx.raw('array_append(completion_timestamps, ?::timestamptz)', [at.toISOString()]) };
}
